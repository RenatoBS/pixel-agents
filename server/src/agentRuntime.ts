/**
 * AgentRuntime: shared agent lifecycle core for VS Code and standalone modes.
 *
 * Owns all infrastructure that both PixelAgentsViewProvider (VS Code) and the
 * standalone CLI need: timer Maps, file watchers, HookEventHandler, DismissalTracker,
 * session scanning, and agent removal. Adapters (VS Code, CLI) create an instance
 * and register platform-specific lifecycle callbacks.
 *
 * This is the single source of truth for agent lifecycle wiring. No duplication.
 */

import * as fs from 'fs';
import * as path from 'path';

import type { HookProvider } from '../../core/src/provider.js';
import * as agentCandidates from './agentCandidates.js';
import type { AgentStateStore } from './agentStateStore.js';
import {
  DEFAULT_MAX_CONTEXT_TOKENS,
  TRANSCRIPT_PATH_RETRY_DELAY_MS,
  TRANSCRIPT_PATH_RETRY_MAX_ATTEMPTS,
} from './constants.js';
import { DismissalTracker } from './dismissalTracker.js';
import {
  adoptExternalSessionFromHook,
  attachResolvedTranscriptPath,
  ensureProjectScan,
  isTrackedProjectDir,
  isTrackedWorkspacePath,
  reassignAgentToFile,
  reconcilePendingLaunchFromHook,
  scanForBackgroundAgentFiles,
  scanForTeammateFiles,
  setAgentDetachCallback,
  setAgentRemovalCallback,
  setDismissalTracker,
  setHookProviders as setFileWatcherHookProviders,
  setSubagentWatch,
  setTeammateRegisterCallback,
  setTeammateRemovalCallback,
  setTeamProvider,
  startExternalSessionScanning,
  startFileWatching,
  startStaleExternalAgentCheck,
  trackWorkspacePath as trackWorkspacePathInFileWatcher,
} from './fileWatcher.js';
import type { HookEvent } from './hookEventHandler.js';
import { HookEventHandler } from './hookEventHandler.js';
import { assignPaletteIfNeeded } from './paletteAssigner.js';
import { PathSet, pathsMatch } from './pathKey.js';
import {
  bundledProviders,
  canOpenAgentTerminal,
  inferProviderIdFromTranscriptPath,
} from './providers/index.js';
import { SessionRouter } from './sessionRouter.js';
import { SubagentWatch } from './subagentWatch.js';
import { cancelPermissionTimer, cancelWaitingTimer } from './timerManager.js';
import {
  setBackgroundAgentCompletedCallback,
  setBackgroundAgentDetectedCallback,
  setHookProviders,
  setTeamSwitchCallback,
} from './transcriptParser.js';
import {
  readTranscriptSessionId,
  readTranscriptWorkingDirectory,
} from './transcriptWorkingDirectory.js';
import type { AgentState } from './types.js';

/** Callbacks that adapters register for platform-specific behavior. */
export interface RuntimeLifecycleCallbacks {
  /** Called after an agent is removed. Adapters use this to dismiss JSONL files, etc. */
  onAgentRemoved?: (agentId: number, agent: AgentState) => void;
  /** Called when a teammate is removed. */
  onTeammateRemoved?: (teammateId: number, agent: AgentState, source: string) => void;
  /** A + Agent launch just learned its real session id (Cursor/Codex). */
  onPendingLaunchReconciled?: (agent: AgentState) => void;
}

export class AgentRuntime {
  // Per-agent timer Maps (shared by all fileWatcher/hookEventHandler operations)
  readonly fileWatchers = new Map<number, fs.FSWatcher>();
  readonly pollingTimers = new Map<number, ReturnType<typeof setInterval>>();
  readonly waitingTimers = new Map<number, ReturnType<typeof setTimeout>>();
  readonly permissionTimers = new Map<number, ReturnType<typeof setTimeout>>();
  readonly jsonlPollTimers = new Map<number, ReturnType<typeof setInterval>>();

  // Scanning state. PathSet (not Set) so a transcript adopted via hooks is still
  // recognized as known when a scanner rebuilds the path from the workspace folder
  // -- the two spellings differ by drive-letter case on Windows.
  readonly knownJsonlFiles = new PathSet();
  readonly projectScanTimer = { current: null as ReturnType<typeof setInterval> | null };
  readonly activeAgentId = { current: null as number | null };
  private externalScanTimer: ReturnType<typeof setInterval> | null = null;
  private staleCheckTimer: ReturnType<typeof setInterval> | null = null;

  // Configuration refs (mutable, shared with scanners)
  readonly watchAllSessions = { current: false };
  readonly hooksEnabled = { current: true };

  // Dependencies
  readonly dismissalTracker = new DismissalTracker();
  /** Shadow-store watcher for unnamed background spawns (sub-agents). */
  readonly subagentWatch: SubagentWatch;
  private hookEventHandler: HookEventHandler;
  private lifecycleCallbacks: RuntimeLifecycleCallbacks = {};

  constructor(
    private readonly store: AgentStateStore,
    private readonly providers: ReadonlyMap<string, HookProvider>,
  ) {
    // Wire module-level dependencies
    setDismissalTracker(this.dismissalTracker);
    setHookProviders(this.providers);
    setFileWatcherHookProviders(this.providers);
    this.subagentWatch = new SubagentWatch(store);
    setSubagentWatch(this.subagentWatch);
    // Agent Teams is Claude-only today; the first (and, in practice, only)
    // registered provider with `.team` set wins. Providers without team support
    // simply don't set HookProvider.team, so this loop is a no-op for them.
    for (const provider of this.providers.values()) {
      if (provider.team) {
        setTeamProvider(provider.team);
      }
    }
    setAgentRemovalCallback((id) => this.removeAgent(id));
    setAgentDetachCallback((id) => this.detachAgent(id));
    setTeammateRemovalCallback((id) => this.removeTeammate(id, 'team-config'));
    // New-style teammates run their own sessions; registering routes their hook
    // events (PreToolUse, Stop, SessionEnd) directly to the teammate agent.
    setTeammateRegisterCallback((sessionId, agentId) => this.registerAgent(sessionId, agentId));
    // Background spawns (teams OFF): classify by sidecar name on spawn (named
    // -> teammate character, unnamed -> shadow-watched sub-agent), remove when
    // the completion queue-operation lands on the lead.
    setBackgroundAgentDetectedCallback((leadId) => {
      scanForBackgroundAgentFiles(
        leadId,
        this.store,
        this.store.nextAgentId,
        this.fileWatchers,
        this.pollingTimers,
        this.waitingTimers,
        this.permissionTimers,
        () => this.store.persist(),
        undefined,
      );
    });
    setBackgroundAgentCompletedCallback((leadId, toolUseId) => {
      for (const [id, agent] of this.store) {
        if (agent.leadAgentId === leadId && agent.spawnToolUseId === toolUseId) {
          this.removeTeammate(id, 'background-complete');
          break;
        }
      }
      // Unnamed spawns live in the shadow store; the webview sub-character is
      // cleared by the lead-side queue-op subagentClear, not by this call.
      this.subagentWatch.removeBySpawn(leadId, toolUseId);
    });
    // A resumed lead that spawns again belongs to a freshly minted implicit
    // team; its previous team's teammates are defunct. Promoted anonymous
    // background agents (leadAgentId but no teamName) are left untouched.
    setTeamSwitchCallback((leadId, previousTeamName) => {
      const stale = [...this.store].filter(
        ([, a]) => a.leadAgentId === leadId && a.teamName === previousTeamName,
      );
      for (const [id] of stale) {
        this.removeTeammate(id, 'team-switch');
      }
    });

    this.hookEventHandler = new HookEventHandler(
      store,
      this.waitingTimers,
      this.permissionTimers,
      providers,
      new SessionRouter(),
      this.watchAllSessions,
    );

    // Wire hook lifecycle callbacks to shared agent operations
    this.hookEventHandler.setLifecycleCallbacks({
      onExternalSessionDetected: (sessionId, transcriptPath, cwd, providerId) => {
        const provider = providers.get(providerId);
        // Some providers' SessionStart hook doesn't ship transcript_path directly
        // (Cursor, Codex) -- ask the provider to resolve it from the session id
        // now that we know it, before falling back to hooks-only adoption.
        let resolvedTranscriptPath = transcriptPath;
        if (!resolvedTranscriptPath && provider?.resolveTranscriptPath) {
          resolvedTranscriptPath = provider.resolveTranscriptPath(sessionId, cwd);
        }
        // Derive the tracked-project-dir check from the provider's own
        // getSessionDirs(cwd) rather than the transcript file's dirname: some
        // providers nest session files one or more levels below their tracked
        // project dir (e.g. Cursor's <projectDir>/<sessionId>/<sessionId>.jsonl),
        // so "dirname(transcriptPath)" would never match what ensureProjectScan
        // registered for that workspace.
        const providerProjectDir = provider?.getSessionDirs?.(cwd)?.[0];
        const projectDir =
          providerProjectDir ??
          (resolvedTranscriptPath ? path.dirname(resolvedTranscriptPath) : cwd);
        // Teammate session of a tracked lead? Attach it as a teammate character
        // instead of adopting a generic external agent -- and regardless of the
        // Watch All Sessions setting: tracking the lead is the opt-in for its
        // team. (Newer harnesses run every spawned agent as an independent
        // top-level session that fires its own hooks.) Team support is Claude-only
        // (provider.team is undefined for Cursor/Codex), so this is a no-op for them.
        if (resolvedTranscriptPath) {
          const teamMeta = provider?.team?.getTeamMetadataForSession(resolvedTranscriptPath);
          if (teamMeta?.teamName && teamMeta.agentName) {
            for (const [leadId, lead] of this.store) {
              if (lead.teamName !== teamMeta.teamName || lead.leadAgentId !== undefined) continue;
              console.log(
                `[Pixel Agents] Hook: session ${sessionId.slice(0, 8)}... is teammate "${teamMeta.agentName}" of Agent ${leadId}, attaching`,
              );
              scanForTeammateFiles(
                lead.projectDir,
                lead.sessionId,
                leadId,
                this.store.nextAgentId,
                this.store,
                this.fileWatchers,
                this.pollingTimers,
                this.waitingTimers,
                this.permissionTimers,
                () => this.store.persist(),
                undefined,
              );
              break;
            }
            // Done only if discovery actually adopted this transcript. Old-style
            // tmux teammates (non-UUID transcript names outside discovery's scan)
            // fall through to normal external adoption and self-identify from
            // their record tags.
            for (const a of this.store.values()) {
              if (pathsMatch(a.jsonlFile, resolvedTranscriptPath)) return;
            }
          }
        }
        // Providers whose storage directory isn't workspace-scoped (Codex:
        // partitions by date, not by project -- see getSessionDirs) resolve
        // EVERY cwd to the same projectDir, so isTrackedProjectDir(projectDir)
        // is true for their sessions regardless of which workspace they came
        // from the moment any one of their sessions has been scanned once.
        // Check the session's own cwd against the workspaces actually open
        // instead, so a Codex session from an unrelated project still isn't
        // adopted just because this process also has a Codex session tracked
        // elsewhere.
        const isTracked =
          provider?.sessionDirsAreWorkspaceScoped === false
            ? isTrackedWorkspacePath(cwd)
            : isTrackedProjectDir(projectDir);
        if (!isTracked && !this.watchAllSessions.current) {
          console.log(
            `[Pixel Agents] Hook: external session ${sessionId.slice(0, 8)}... not adopted ` +
              `(project untracked, Watch All Sessions off)`,
          );
          return;
        }
        // A pending placeholder means this hook is completing a Launch the
        // user already initiated here (Cursor/Codex generate their own
        // session id, so launchNewTerminal seeds a `pending-<providerId>-*`
        // placeholder and this hook resolves it) -- not a newly-detected
        // external session. It must complete immediately either way, same
        // as before this session's candidate-confirmation flow existed.
        let adoptedAgentId: number | undefined;
        const reconciled = reconcilePendingLaunchFromHook(
          sessionId,
          resolvedTranscriptPath,
          cwd,
          this.knownJsonlFiles,
          this.store,
          this.fileWatchers,
          this.pollingTimers,
          this.waitingTimers,
          this.permissionTimers,
          () => this.store.persist(),
          (agent) => {
            adoptedAgentId = agent.id;
            this.registerAgent(agent.sessionId, agent.id);
          },
          providerId,
        );

        if (reconciled) {
          // The first resolveTranscriptPath attempt above can race the CLI's own
          // lazy file creation (Cursor/Codex write the transcript on first turn,
          // not at process start) and come up empty -- the placeholder is left
          // with no jsonlFile. Retry a few times so Summary/History (and heuristic
          // JSONL parsing) recover once the file actually appears, instead of the
          // agent being stuck hooks-only forever.
          if (!resolvedTranscriptPath && provider?.resolveTranscriptPath && adoptedAgentId !== undefined) {
            this.retryResolveTranscriptPath(adoptedAgentId, sessionId, cwd, provider, 1);
          }
          const launched = adoptedAgentId !== undefined ? this.store.get(adoptedAgentId) : undefined;
          if (launched) this.lifecycleCallbacks.onPendingLaunchReconciled?.(launched);
          return;
        }

        // Anything else is a genuine "session Pixel Agents didn't start" --
        // propose it as a candidate awaiting user confirmation instead of
        // creating a character automatically (see agentCandidates.ts).
        const candidate = agentCandidates.propose({
          providerId,
          sessionId,
          transcriptPath: resolvedTranscriptPath,
          cwd,
          folderName: cwd ? path.basename(cwd) : undefined,
        });
        if (candidate) this.store.broadcast({ type: 'agentCandidateDetected', ...agentCandidates.toSummary(candidate) });
      },
      onSessionClear: (agentId, newSessionId, newTranscriptPath) => {
        if (newTranscriptPath) {
          this.knownJsonlFiles.add(newTranscriptPath);
          reassignAgentToFile(
            agentId,
            newTranscriptPath,
            this.store,
            this.fileWatchers,
            this.pollingTimers,
            this.waitingTimers,
            this.permissionTimers,
            () => this.store.persist(),
          );
        }
        const agent = this.store.get(agentId);
        if (agent) {
          this.unregisterAgent(agent.sessionId);
          agent.sessionId = newSessionId;
          this.registerAgent(agent.sessionId, agent.id);
        }
      },
      onSessionResume: (transcriptPath) => {
        this.dismissalTracker.clearDismissal(transcriptPath);
        this.dismissalTracker.clearSeededMtime(transcriptPath);
        this.knownJsonlFiles.delete(transcriptPath);
      },
      onTeammateDetected: (parentAgentId, sessionId, _agentType) => {
        const parentAgent = this.store.get(parentAgentId);
        if (!parentAgent) return;
        scanForTeammateFiles(
          parentAgent.projectDir,
          sessionId,
          parentAgentId,
          this.store.nextAgentId,
          this.store,
          this.fileWatchers,
          this.pollingTimers,
          this.waitingTimers,
          this.permissionTimers,
          () => this.store.persist(),
          // Don't register inline teammates: they share the lead's sessionId
          // and registering them would overwrite the lead in the session router.
          undefined,
        );
      },
      onTeammateRemoved: (teammateAgentId) => {
        this.removeTeammate(teammateAgentId, 'hooks');
      },
      onSessionEnd: (agentId) => {
        const agent = this.store.get(agentId);
        if (!agent) return;
        // Covers real team leads AND leads of background teammates (which
        // have children but no teamName). No-op when childless.
        this.removeTeammates(agentId);
        // Unnamed background spawns die with their lead's session too.
        this.subagentWatch.removeByLead(agentId);
        if (agent.isExternal) {
          // The session genuinely ended, but the character stays -- just
          // disconnected -- until the user archives it from Pixel Agents
          // (decision: SessionEnd alone never archives). Skip dismiss() here
          // on purpose: the agent keeps its jsonlFile "known" in the store,
          // so a later /resume of the same session re-attaches to this same
          // character (adoptExternalSessionFromHook already guards against
          // adopting a file that's still tracked by an agent) instead of
          // dismiss blocking readoption for nothing.
          this.unregisterAgent(agent.sessionId);
          this.detachAgent(agentId);
        } else {
          this.dismissalTracker.clearSeededMtime(agent.jsonlFile);
          this.dismissalTracker.dismiss(agent.jsonlFile);
        }
      },
    });
  }

  /** Register adapter-specific lifecycle callbacks. */
  setLifecycleCallbacks(callbacks: RuntimeLifecycleCallbacks): void {
    this.lifecycleCallbacks = callbacks;
  }

  // ── Hook event routing ──

  /** Route an incoming hook event to the appropriate agent. */
  handleHookEvent(providerId: string, event: Record<string, unknown>): void {
    this.hookEventHandler.handleEvent(providerId, event as HookEvent);
  }

  /** Register an agent with the hook event handler for session->agent mapping. */
  registerAgent(sessionId: string, agentId: number): void {
    this.hookEventHandler.registerAgent(sessionId, agentId);
  }

  /** Unregister an agent from the hook event handler. */
  unregisterAgent(sessionId: string): void {
    this.hookEventHandler.unregisterAgent(sessionId);
  }

  // ── Agent removal (shared cleanup) ──

  /** Stop every timer/watcher tracking an agent, without touching the store.
   *  Shared by removeAgent, archiveAgent, detachAgent, and dispose(). */
  private stopWatchersFor(id: number): void {
    // Stop JSONL poll timer
    const jpTimer = this.jsonlPollTimers.get(id);
    if (jpTimer) {
      clearInterval(jpTimer);
    }
    this.jsonlPollTimers.delete(id);

    // Stop file watching
    this.fileWatchers.get(id)?.close();
    this.fileWatchers.delete(id);
    const pt = this.pollingTimers.get(id);
    if (pt) {
      clearInterval(pt);
    }
    this.pollingTimers.delete(id);

    // Cancel timers
    cancelWaitingTimer(id, this.waitingTimers);
    cancelPermissionTimer(id, this.permissionTimers);
  }

  /** Remove an agent for real: stop watchers, cancel timers, delete from
   *  store, persist the deletion. This is a genuine, permanent removal --
   *  restricted today to teammates/sub-agents (removeTeammate/removeTeammates)
   *  and to "never a real session" phantoms. A top-level agent the user closes
   *  from Pixel Agents goes through archiveAgent() instead, which keeps its
   *  identity; a top-level agent whose terminal/process just died goes through
   *  detachAgent(), which also keeps it. See CONTEXT.md's Dismiss vs Archived
   *  vs Orphaned distinction. */
  removeAgent(id: number): void {
    const agent = this.store.get(id);
    if (!agent) return;

    this.stopWatchersFor(id);

    // Notify adapter before deleting from store
    this.lifecycleCallbacks.onAgentRemoved?.(id, agent);

    // Remove from store (fires agentRemoved event) and persist
    this.store.delete(id);
    this.store.persist();
  }

  /** Archive a top-level agent: the user closed it from Pixel Agents. Stops
   *  watchers/timers (it's invisible now, no need to keep tailing its JSONL),
   *  clears any terminalRef (an archived agent has no live terminal by
   *  definition -- also what keeps VS Code's onDidCloseTerminal from later
   *  matching this agent and mistaking its own dispose() echo for a terminal
   *  dying on its own), marks it archived in the store (stays in the Map --
   *  see AgentStateStore.setArchived), and persists. Adapters that also own
   *  a live terminal (VS Code) must capture their own reference to it BEFORE
   *  calling this and dispose() it themselves afterwards -- agent.terminalRef
   *  is gone by the time this returns. Never called for teammates/sub-agents
   *  (decision: archiving is main-agent only; use removeAgent/removeTeammate
   *  for those instead). */
  archiveAgent(id: number): void {
    const agent = this.store.get(id);
    if (!agent || agent.archived) return;
    this.stopWatchersFor(id);
    agent.terminalRef = undefined;
    this.lifecycleCallbacks.onAgentRemoved?.(id, agent);
    this.store.setArchived(id, true);
    this.store.persist();
  }

  /** Restore a previously archived agent back to the office: un-marks it,
   *  persists, and resumes JSONL watching/hook routing if its transcript
   *  still exists. Deliberately never spawns or attaches a terminal -- that
   *  stays a separate, explicit action via the existing resume/focus
   *  affordance (canOpenAgentTerminal), the same one an agent detached by a
   *  dead terminal already relies on. */
  unarchiveAgent(id: number): void {
    const agent = this.store.get(id);
    if (!agent || !agent.archived) return;
    this.store.setArchived(id, false);
    this.store.persist();
    if (agent.jsonlFile) {
      try {
        if (fs.existsSync(agent.jsonlFile)) {
          const stat = fs.statSync(agent.jsonlFile);
          agent.fileOffset = stat.size;
          startFileWatching(
            id,
            agent.jsonlFile,
            this.store,
            this.fileWatchers,
            this.pollingTimers,
            this.waitingTimers,
            this.permissionTimers,
          );
        }
      } catch {
        /* ignore stat errors on unarchive */
      }
    }
    this.registerAgent(agent.sessionId, id);
  }

  /** Confirm a detected session as a real agent: pulls the candidate's data
   *  and performs the actual adoption (adoptExternalSessionFromHook) --
   *  identical to what used to happen automatically before the
   *  candidate-confirmation flow existed. Creating the AgentState fires
   *  agentAdded on the store, which the broadcast layer already translates
   *  into agentCreated -- no separate broadcast for that half. Still
   *  broadcasts agentCandidateDismissed for the candidateId itself, though:
   *  it's no longer pending either way (accepted, not rejected, but every
   *  client showing a Discovered Sessions list needs it gone from there the
   *  same way). No-op if the candidate id is unknown (already
   *  accepted/dismissed/dropped). */
  acceptCandidate(candidateId: string): void {
    const candidate = agentCandidates.accept(candidateId);
    if (!candidate) return;
    this.store.broadcast({ type: 'agentCandidateDismissed', candidateId });
    adoptExternalSessionFromHook(
      candidate.sessionId,
      candidate.transcriptPath,
      candidate.cwd ?? '',
      this.knownJsonlFiles,
      this.store.nextAgentId,
      this.store,
      this.fileWatchers,
      this.pollingTimers,
      this.waitingTimers,
      this.permissionTimers,
      () => this.store.persist(),
      (agent) => this.registerAgent(agent.sessionId, agent.id),
      candidate.providerId,
    );
  }

  /** Reject a detected session by user choice: drops the candidate (with a
   *  cooldown so the next scan tick doesn't immediately re-propose the same
   *  session) and broadcasts agentCandidateDismissed. No-op if the id is
   *  already gone. */
  dismissCandidate(candidateId: string): void {
    if (!agentCandidates.list().some((c) => c.id === candidateId)) return;
    agentCandidates.dismiss(candidateId);
    this.store.broadcast({ type: 'agentCandidateDismissed', candidateId });
  }

  /** Detach a top-level agent from a terminal/process that died or ended on
   *  its own -- NOT a user decision, so identity is never touched: the agent
   *  stays in the store, active, just without a live terminalRef. Stops
   *  watchers/timers (nothing more will arrive on this connection) and
   *  broadcasts the new terminal availability so an already-open panel
   *  reflects it without a reload. Never persists a removal. */
  detachAgent(id: number): void {
    const agent = this.store.get(id);
    if (!agent) return;
    this.stopWatchersFor(id);
    agent.terminalRef = undefined;
    this.store.broadcast({
      type: 'agentTerminalAvailability',
      id,
      available: canOpenAgentTerminal(agent, this.store),
    });
  }

  /** Remove a single teammate agent. */
  removeTeammate(teammateId: number, source: string): void {
    const agent = this.store.get(teammateId);
    if (!agent) return;
    console.log(`[Pixel Agents] Removing teammate ${teammateId} (source: ${source})`);
    this.dismissalTracker.dismiss(agent.jsonlFile);
    // Background teammates (spawnToolUseId set) share the LEAD's session id;
    // unregistering it would knock the lead itself out of the session router.
    if (!agent.spawnToolUseId) {
      this.unregisterAgent(agent.sessionId);
    }
    this.lifecycleCallbacks.onTeammateRemoved?.(teammateId, agent, source);
    this.removeAgent(teammateId);
    if (agent.leadAgentId !== undefined) {
      this.demoteLeadIfTeamEmpty(agent.leadAgentId);
    }
  }

  /** Drop the LEAD badge when the last teammate leaves. teamName is kept: it
   *  still routes discovery of late-arriving teammates of the same generation
   *  (and linkTeammates / the derived-team path re-badge on the next spawn). */
  private demoteLeadIfTeamEmpty(leadId: number): void {
    const lead = this.store.get(leadId);
    if (!lead || !lead.isTeamLead) return;
    for (const a of this.store.values()) {
      if (a.leadAgentId === leadId) return;
    }
    lead.isTeamLead = undefined;
    this.store.broadcast({
      type: 'agentTeamInfo',
      id: leadId,
      teamName: lead.teamName,
      agentName: lead.agentName,
      isTeamLead: undefined,
      leadAgentId: lead.leadAgentId,
    });
    this.store.persist();
  }

  /** Bounded retry for providers whose transcript file didn't exist yet at
   *  SessionStart (see the comment at the onExternalSessionDetected call site).
   *  Stops as soon as the agent is gone or already has a jsonlFile -- through
   *  this retry or any other path (e.g. a later /clear reassignment). */
  private retryResolveTranscriptPath(
    agentId: number,
    sessionId: string,
    cwd: string,
    provider: HookProvider,
    attempt: number,
  ): void {
    if (attempt > TRANSCRIPT_PATH_RETRY_MAX_ATTEMPTS) return;
    setTimeout(() => {
      const agent = this.store.get(agentId);
      if (!agent || agent.jsonlFile) return;
      const found = provider.resolveTranscriptPath?.(sessionId, cwd);
      if (found) {
        attachResolvedTranscriptPath(
          agentId,
          found,
          this.store,
          this.knownJsonlFiles,
          this.fileWatchers,
          this.pollingTimers,
          this.waitingTimers,
          this.permissionTimers,
          () => this.store.persist(),
        );
        return;
      }
      this.retryResolveTranscriptPath(agentId, sessionId, cwd, provider, attempt + 1);
    }, TRANSCRIPT_PATH_RETRY_DELAY_MS);
  }

  /** Remove all teammates of a lead agent. */
  removeTeammates(leadId: number): void {
    const teammates: number[] = [];
    for (const [id, agent] of this.store) {
      if (agent.leadAgentId === leadId) {
        teammates.push(id);
      }
    }
    for (const id of teammates) {
      const agent = this.store.get(id);
      if (agent) {
        console.log(`[Pixel Agents] Removing teammate ${id} (lead ${leadId} closed)`);
        this.dismissalTracker.dismiss(agent.jsonlFile);
        if (!agent.spawnToolUseId) {
          this.unregisterAgent(agent.sessionId);
        }
        this.removeAgent(id);
      }
    }
  }

  // ── Scanning ──

  /** Register a raw workspace/cwd path (not a provider storage dir) as tracked,
   *  so isTrackedWorkspacePath() recognizes sessions launched from it. Needed
   *  alongside startProjectScan()'s provider-storage-dir tracking for providers
   *  whose storage directory isn't workspace-scoped -- see onExternalSessionDetected. */
  trackWorkspacePath(dir: string): void {
    trackWorkspacePathInFileWatcher(dir);
  }

  /** Start project-level scanning for a directory. */
  startProjectScan(
    projectDir: string,
    onAgentCreated?: (agent: AgentState) => void,
    providerId?: string,
  ): void {
    ensureProjectScan(
      projectDir,
      this.knownJsonlFiles,
      this.projectScanTimer,
      this.activeAgentId,
      this.store.nextAgentId,
      this.store,
      this.fileWatchers,
      this.pollingTimers,
      this.waitingTimers,
      this.permissionTimers,
      () => this.store.persist(),
      onAgentCreated ?? ((agent) => this.registerAgent(agent.sessionId, agent.id)),
      this.hooksEnabled,
      providerId,
    );
  }

  /** Start external session scanning (detects sessions from other terminals). */
  startExternalScanning(projectDir: string): void {
    if (this.externalScanTimer) return;

    this.externalScanTimer = startExternalSessionScanning(
      projectDir,
      this.knownJsonlFiles,
      this.store.nextAgentId,
      this.store,
      this.fileWatchers,
      this.pollingTimers,
      this.waitingTimers,
      this.permissionTimers,
      this.jsonlPollTimers,
      () => this.store.persist(),
      this.watchAllSessions,
      this.hooksEnabled,
    );
  }

  /** Start stale external agent check (detaches agents whose JSONL files are deleted). */
  startStaleCheck(): void {
    if (this.staleCheckTimer) return;

    this.staleCheckTimer = startStaleExternalAgentCheck(
      this.store,
      this.hooksEnabled,
    );
  }

  // ── Restore persisted external agents (standalone) ──

  /**
   * Re-create external agents from the adapter's persistence on startup.
   * Only external agents are restorable here (no terminal to rebind).
   * VS Code uses its own restoreAgents() in agentManager.ts to also handle
   * terminal agents via vscode.window.terminals.
   */
  restoreExternalAgents(): void {
    const adapter = this.store.getAdapter();
    if (!adapter) return;
    const persisted = adapter.loadAgents();
    if (persisted.length === 0) return;

    let maxId = 0;
    // Whether this pass left any persisted entry unrestored for a reason that
    // could be transient (its jsonlFile wasn't found -- see the comment on
    // the final store.persist() call below for why this matters).
    let anyEntrySkippedThisPass = false;

    for (const p of persisted) {
      if (!p.isExternal) continue;
      // Background-spawn children (a leadAgentId but no teamName) are derived
      // state: the 1s scan re-materializes them from sidecars while their spawn
      // is live. Restoring them directly would resurrect immortal characters
      // (also skips stale entries written by older builds that persisted them).
      if (p.leadAgentId !== undefined && !p.teamName) continue;
      // Archived agents don't need a live transcript to restore -- they're
      // invisible until unarchived (requestArchivedAgents/unarchiveAgent), so
      // skip the existence check entirely rather than treating a missing
      // file as a transient skip.
      if (!p.archived) {
        try {
          if (!fs.existsSync(p.jsonlFile)) {
            anyEntrySkippedThisPass = true;
            continue;
          }
        } catch {
          anyEntrySkippedThisPass = true;
          continue;
        }
      }
      if (this.store.has(p.id)) {
        this.knownJsonlFiles.add(p.jsonlFile);
        if (p.id > maxId) maxId = p.id;
        continue;
      }

      const providerId = p.providerId ?? inferProviderIdFromTranscriptPath(p.jsonlFile);
      // Drop already-persisted phantoms from a provider's bulk-import quirk (e.g.
      // Codex Desktop's history sync) -- they were never live sessions and would
      // otherwise resurrect on every restart even after the scanner stops
      // re-adopting new ones.
      const provider = providerId ? bundledProviders.get(providerId) : undefined;
      if (provider?.isAdoptableGlobalSession?.(p.jsonlFile) === false) continue;
      const workingDirectory = p.workingDirectory ?? readTranscriptWorkingDirectory(p.jsonlFile);
      const restoredSessionId =
        readTranscriptSessionId(p.jsonlFile, providerId) ??
        p.sessionId ??
        path.basename(p.jsonlFile, '.jsonl');
      const agent: AgentState = {
        id: p.id,
        sessionId: restoredSessionId,
        terminalRef: undefined,
        isExternal: true,
        workingDirectory,
        projectDir: p.projectDir,
        jsonlFile: p.jsonlFile,
        fileOffset: 0,
        lineBuffer: '',
        activeToolIds: new Set(),
        activeToolStatuses: new Map(),
        activeToolNames: new Map(),
        activeSubagentToolIds: new Map(),
        activeSubagentToolNames: new Map(),
        // Live spawn ids survive the restart so the 1s scan can re-adopt the
        // spawns' transcripts and the completion queue-op still matches.
        backgroundAgentToolIds: new Set(p.backgroundAgentToolIds ?? []),
        isWaiting: false,
        permissionSent: false,
        hadToolsInTurn: false,
        lastDataAt: 0,
        linesProcessed: 0,
        seenUnknownRecordTypes: new Set(),
        folderName: workingDirectory ? path.basename(workingDirectory) : p.folderName,
        label: p.label,
        hookDelivered: false,
        contextTokens: 0,
        maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
        providerId,
        teamName: p.teamName,
        agentName: p.agentName,
        isTeamLead: p.isTeamLead,
        leadAgentId: p.leadAgentId,
        teamUsesTmux: p.teamUsesTmux,
        palette: p.palette,
        hueShift: p.hueShift,
        archived: p.archived,
        archivedAt: p.archivedAt,
      };

      assignPaletteIfNeeded(agent, this.store);
      this.store.set(p.id, agent);
      this.knownJsonlFiles.add(p.jsonlFile);

      if (p.archived) {
        // Loaded for identity only -- no watcher, no hook routing, invisible
        // to the office until unarchiveAgent() brings it back.
        if (p.id > maxId) maxId = p.id;
        console.log(`[Pixel Agents] Restored archived agent ${p.id} -> ${path.basename(p.jsonlFile)}`);
        continue;
      }

      try {
        const stat = fs.statSync(p.jsonlFile);
        agent.fileOffset = stat.size;
        startFileWatching(
          p.id,
          p.jsonlFile,
          this.store,
          this.fileWatchers,
          this.pollingTimers,
          this.waitingTimers,
          this.permissionTimers,
        );
      } catch {
        /* ignore stat errors on restore */
      }

      this.registerAgent(agent.sessionId, agent.id);

      if (p.id > maxId) maxId = p.id;
      console.log(
        `[Pixel Agents] Restored external agent ${p.id} -> ${path.basename(p.jsonlFile)}`,
      );
    }

    if (maxId >= this.store.nextAgentId.current) {
      this.store.nextAgentId.current = maxId + 1;
    }

    // Re-persist ONLY when nothing was skipped this pass -- see the matching
    // comment in adapters/vscode/agentManager.ts's restoreAgents(). persist()
    // does a full overwrite from the live in-memory store, so persisting right
    // after a pass that skipped an entry (its jsonlFile momentarily failed the
    // existsSync check) would permanently erase that entry, even though the
    // skip may be transient. Genuine removal already persists correctly
    // through removeAgent()/removeTeammate(); a later restore pass still has
    // the full list to try again when we skip this write.
    if (!anyEntrySkippedThisPass) {
      this.store.persist();
    }
  }

  // ── Cleanup ──

  /** Clean up all scanners, timers, and in-memory watchers. Called on
   *  shutdown (window closing, server stopping). This must NEVER remove or
   *  archive agents: the process is exiting, not the user closing a
   *  character. The file on disk already reflects the last real mutation --
   *  stopping watchers here is pure memory cleanup, not a store/persistence
   *  operation, so every agent (and its identity) is exactly where it was
   *  the next time this process (or another window sharing the same
   *  persisted state) starts up. */
  dispose(): void {
    this.hookEventHandler.dispose();
    this.subagentWatch.dispose();

    if (this.projectScanTimer.current) {
      clearInterval(this.projectScanTimer.current);
      this.projectScanTimer.current = null;
    }
    if (this.externalScanTimer) {
      clearInterval(this.externalScanTimer);
      this.externalScanTimer = null;
    }
    if (this.staleCheckTimer) {
      clearInterval(this.staleCheckTimer);
      this.staleCheckTimer = null;
    }

    for (const id of [...this.store.keys()]) {
      this.stopWatchersFor(id);
    }
  }
}
