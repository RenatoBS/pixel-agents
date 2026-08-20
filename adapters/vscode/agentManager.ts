import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import type { StateAdapter } from '../../core/src/adapter.js';
import { resendAgentActivity } from '../../server/src/agentActivityResend.js';
import { AgentStateStore } from '../../server/src/agentStateStore.js';
import { DEFAULT_MAX_CONTEXT_TOKENS, JSONL_POLL_INTERVAL_MS } from '../../server/src/constants.js';
import {
  ensureProjectScan,
  readNewLines,
  reassignAgentToFile,
  startFileWatching,
} from '../../server/src/fileWatcher.js';
import { loadLayout } from '../../server/src/layoutPersistence.js';
import { assignPaletteIfNeeded } from '../../server/src/paletteAssigner.js';
import { CLAUDE_TERMINAL_NAME_PREFIX } from '../../server/src/providers/hook/claude/constants.js';
import {
  bundledProviders,
  claudeProvider,
  inferProviderIdFromTranscriptPath,
} from '../../server/src/providers/index.js';
import { cancelPermissionTimer, cancelWaitingTimer } from '../../server/src/timerManager.js';
import {
  readTranscriptSessionId,
  readTranscriptWorkingDirectory,
} from '../../server/src/transcriptWorkingDirectory.js';
import type { AgentState, PersistedAgent } from '../../server/src/types.js';

/** Default provider id used when a caller doesn't specify one (e.g. auto-spawn,
 *  or callers written before multi-provider support). */
export const DEFAULT_PROVIDER_ID = 'claude';

/**
 * Whether the current VS Code window can open this agent's terminal surface.
 * A running terminal can be focused directly; sessions observed from another
 * window can be resumed into a newly-created local terminal when their
 * provider supports exact-session resume.
 */
export function canOpenAgentTerminal(agent: AgentState, agents: AgentStateStore): boolean {
  const owner =
    agent.terminalRef || agent.leadAgentId === undefined ? agent : agents.get(agent.leadAgentId) ?? agent;
  if (owner.terminalRef) return true;
  if (owner.sessionId.startsWith('pending-')) return false;
  const provider = bundledProviders.get(owner.providerId ?? DEFAULT_PROVIDER_ID) ?? claudeProvider;
  return !!provider.buildResumeCommand;
}

export function getProjectDirPath(cwd?: string, providerId: string = DEFAULT_PROVIDER_ID): string {
  // Fall back to home directory when no workspace folder is open (common on Linux/macOS
  // when VS Code is launched without a folder). The provider's getSessionDirs already
  // implements the Windows case-insensitive fallback for drive-letter casing.
  const workspacePath = cwd || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.homedir();
  const provider = bundledProviders.get(providerId) ?? claudeProvider;
  const dirs = provider.getSessionDirs?.(workspacePath) ?? [];
  if (dirs.length === 0) {
    throw new Error(`${provider.id}Provider.getSessionDirs returned no directories`);
  }
  const projectDir = dirs[0];
  console.log(
    `[Pixel Agents] Terminal: Project dir (${provider.id}): ${workspacePath} → ${projectDir}`,
  );
  return projectDir;
}

export async function launchNewTerminal(
  nextAgentIdRef: { current: number },
  nextTerminalIndexRef: { current: number },
  agents: AgentStateStore,
  activeAgentIdRef: { current: number | null },
  knownJsonlFiles: Set<string>,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  jsonlPollTimers: Map<number, ReturnType<typeof setInterval>>,
  projectScanTimerRef: { current: ReturnType<typeof setInterval> | null },
  persistAgents: () => void,
  folderPath?: string,
  bypassPermissions?: boolean,
  suppressShow?: boolean,
  providerId: string = DEFAULT_PROVIDER_ID,
  label?: string,
  palette?: number,
  hueShift?: number,
): Promise<void> {
  const provider = bundledProviders.get(providerId) ?? claudeProvider;
  const folders = vscode.workspace.workspaceFolders;
  // Use home directory as fallback cwd when no workspace is open (common on Linux/macOS).
  // This ensures the terminal starts in a predictable location that matches the project
  // dir hash the CLI will use for JSONL transcript files.
  const cwd = folderPath || folders?.[0]?.uri.fsPath || os.homedir();
  const isMultiRoot = !!(folders && folders.length > 1);
  const idx = nextTerminalIndexRef.current++;
  const terminal = vscode.window.createTerminal({
    name: `${provider.terminalNamePrefix ?? CLAUDE_TERMINAL_NAME_PREFIX} #${idx}`,
    cwd,
  });
  // When suppressShow is set (auto-spawn + autoShowPanel), keep the panel view
  // on Pixel Agents instead of switching to Terminal. The CLI still runs via
  // sendText below; user can click the character to focus the terminal via
  // the existing focusAgent message handler.
  if (!suppressShow) {
    terminal.show();
  }

  // Cursor/Codex don't support a caller-chosen session id (usesCallerAssignedSessionId
  // is falsy for them) -- they generate their own once they start, which we only learn
  // via the SessionStart hook. Seed a temporary `pending-<providerId>-*` placeholder;
  // the reconciliation logic in fileWatcher.adoptExternalSessionFromHook swaps it for
  // the real id once that hook arrives, instead of spawning a second, duplicate agent.
  const usesCallerAssignedSessionId = provider.usesCallerAssignedSessionId === true;
  const sessionId = usesCallerAssignedSessionId
    ? crypto.randomUUID()
    : `pending-${providerId}-${crypto.randomUUID()}`;
  const launch = provider.buildLaunchCommand?.(sessionId, cwd, { bypassPermissions });
  if (!launch) {
    throw new Error(`${provider.id}Provider.buildLaunchCommand is not implemented`);
  }
  terminal.sendText([launch.command, ...launch.args].join(' '));

  const projectDir = getProjectDirPath(cwd, providerId);

  // For Claude we pre-register the expected JSONL file so the project scan won't
  // treat it as a /clear file. Cursor/Codex's filename is unknown until the
  // SessionStart hook resolves it -- skip pre-registration.
  const expectedFile = usesCallerAssignedSessionId
    ? path.join(projectDir, `${sessionId}.jsonl`)
    : '';
  if (expectedFile) knownJsonlFiles.add(expectedFile);

  // Create agent immediately (before JSONL file exists)
  const id = nextAgentIdRef.current++;
  // areaMappings is keyed by WorkspaceFolder.name, which can differ from the dir
  // basename, so seat placement needs that name. Pick the most specific containing
  // folder (longest path wins for nested folders).
  const owningFolder = (folders ?? [])
    .filter((f) => cwd === f.uri.fsPath || cwd.startsWith(f.uri.fsPath + path.sep))
    .sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0];
  const folderName = isMultiRoot
    ? (owningFolder?.name ?? (cwd ? path.basename(cwd) : undefined))
    : undefined;
  const agent: AgentState = {
    id,
    sessionId,
    terminalRef: terminal,
    isExternal: false,
    workingDirectory: cwd,
    projectDir,
    jsonlFile: expectedFile,
    fileOffset: 0,
    lineBuffer: '',
    activeToolIds: new Set(),
    activeToolStatuses: new Map(),
    activeToolNames: new Map(),
    activeSubagentToolIds: new Map(),
    activeSubagentToolNames: new Map(),
    backgroundAgentToolIds: new Set(),
    isWaiting: false,
    permissionSent: false,
    hadToolsInTurn: false,
    lastDataAt: 0,
    linesProcessed: 0,
    seenUnknownRecordTypes: new Set(),
    folderName,
    // Left undefined when the user skips the name prompt -- the webview
    // (ToolOverlay) falls back to the CLI's short name (e.g. "Claude") for
    // display, covering this and every other way an agent can appear
    // (external adoption, restore) from one place.
    label: label?.trim() || undefined,
    hookDelivered: false,
    contextTokens: 0,
    maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
    providerId,
    palette,
    hueShift,
    // Cursor has no reliable JSONL-polling support yet; rely on hooks entirely.
    // Codex *does* get real JSONL tailing once its session file is resolved (see
    // the reconciliation logic in fileWatcher.adoptExternalSessionFromHook), so
    // it isn't marked hooks-only here -- only agents whose CLI generates its own
    // session id start this way, and get upgraded on reconciliation if a
    // transcript is found.
    hooksOnly: usesCallerAssignedSessionId ? undefined : true,
  };

  assignPaletteIfNeeded(agent, agents);
  agents.set(id, agent);
  activeAgentIdRef.current = id;
  persistAgents();
  console.log(
    `[Pixel Agents] Terminal: Agent ${id} (${providerId}) - created for terminal ${terminal.name}`,
  );

  ensureProjectScan(
    projectDir,
    knownJsonlFiles,
    projectScanTimerRef,
    activeAgentIdRef,
    nextAgentIdRef,
    agents,
    fileWatchers,
    pollingTimers,
    waitingTimers,
    permissionTimers,
    persistAgents,
    undefined,
    undefined,
    providerId,
  );

  // Cursor/Codex: skip JSONL polling entirely here -- we don't know the filename
  // until the SessionStart hook resolves it (see fileWatcher.adoptExternalSessionFromHook).
  // Hooks power visualization until that reconciliation happens.
  if (!usesCallerAssignedSessionId) return;

  // Poll for the specific JSONL file to appear
  const createdAt = Date.now();
  let pollCount = 0;
  console.log(`[Pixel Agents] Terminal: Agent ${id} - waiting for JSONL at ${agent.jsonlFile}`);
  const pollTimer = setInterval(() => {
    pollCount++;
    try {
      if (fs.existsSync(agent.jsonlFile)) {
        console.log(
          `[Pixel Agents] Terminal: Agent ${id} - found JSONL file ${path.basename(agent.jsonlFile)} (after ${pollCount}s)`,
        );
        clearInterval(pollTimer);
        jsonlPollTimers.delete(id);
        startFileWatching(
          id,
          agent.jsonlFile,
          agents,
          fileWatchers,
          pollingTimers,
          waitingTimers,
          permissionTimers,
        );
        readNewLines(id, agents, waitingTimers, permissionTimers);
      } else if (pollCount === 10) {
        // After 10s of polling, warn with path details to help diagnose path encoding mismatches
        const dirExists = fs.existsSync(projectDir);
        let dirContents = '';
        if (dirExists) {
          try {
            const files = fs.readdirSync(projectDir).filter((f) => f.endsWith('.jsonl'));
            dirContents =
              files.length > 0
                ? `Dir has ${files.length} JSONL file(s): ${files.slice(0, 3).join(', ')}${files.length > 3 ? '...' : ''}`
                : 'Dir exists but has no JSONL files';
          } catch {
            dirContents = 'Dir exists but unreadable';
          }
        } else {
          dirContents = 'Dir does not exist';
        }
        console.warn(
          `[Pixel Agents] Terminal: Agent ${id} - JSONL file not found after 10s. ` +
            `Expected: ${agent.jsonlFile}. ${dirContents}`,
        );
      } else if (pollCount > 10) {
        // Possible /resume: terminal started a different session than expected.
        // Check every tick for a file modified after the agent was created.
        try {
          const trackedFiles = new Set([...agents.values()].map((a) => path.resolve(a.jsonlFile)));
          const candidates = fs
            .readdirSync(projectDir)
            .filter((f) => f.endsWith('.jsonl'))
            .map((f) => {
              const full = path.join(projectDir, f);
              return { file: full, mtime: fs.statSync(full).mtimeMs };
            })
            .filter((c) => !trackedFiles.has(path.resolve(c.file)) && c.mtime > createdAt)
            .sort((a, b) => b.mtime - a.mtime); // newest first

          if (candidates.length > 0) {
            console.log(
              `[Pixel Agents] Terminal: Agent ${id} - /resume detected, reassigning to ${path.basename(candidates[0].file)}`,
            );
            clearInterval(pollTimer);
            jsonlPollTimers.delete(id);
            reassignAgentToFile(
              id,
              candidates[0].file,
              agents,
              fileWatchers,
              pollingTimers,
              waitingTimers,
              permissionTimers,
              persistAgents,
            );
          }
        } catch {
          /* ignore scan errors */
        }
      }
    } catch {
      /* file may not exist yet */
    }
  }, JSONL_POLL_INTERVAL_MS);
  jsonlPollTimers.set(id, pollTimer);
}

export function removeAgent(
  agentId: number,
  store: AgentStateStore,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  jsonlPollTimers: Map<number, ReturnType<typeof setInterval>>,
): void {
  const agent = store.get(agentId);
  if (!agent) return;

  // Stop JSONL poll timer
  const jpTimer = jsonlPollTimers.get(agentId);
  if (jpTimer) {
    clearInterval(jpTimer);
  }
  jsonlPollTimers.delete(agentId);

  // Stop file watching
  fileWatchers.get(agentId)?.close();
  fileWatchers.delete(agentId);
  const pt = pollingTimers.get(agentId);
  if (pt) {
    clearInterval(pt);
  }
  pollingTimers.delete(agentId);

  // Cancel timers
  cancelWaitingTimer(agentId, waitingTimers);
  cancelPermissionTimer(agentId, permissionTimers);

  // Remove from store (fires agentRemoved event) and persist
  store.delete(agentId);
  store.persist();
}

/**
 * Reference implementation of the AgentState → PersistedAgent projection: it shows
 * exactly which fields survive a reload. Kept as the worked example for adapters that
 * persist through a StateAdapter directly; AgentStateStore.persist() is what the
 * VS Code surface calls at runtime.
 *
 * @public
 */
export function persistAgents(agents: AgentStateStore, adapter: StateAdapter): void {
  const persisted: PersistedAgent[] = [];
  for (const agent of agents.values()) {
    // Background-spawn children are derived state — never persisted (the 1s
    // scan re-materializes them from sidecars after a restore).
    if (agent.spawnToolUseId) continue;
    persisted.push({
      id: agent.id,
      sessionId: agent.sessionId,
      terminalName: agent.terminalRef?.name ?? '',
      isExternal: agent.isExternal || undefined,
      jsonlFile: agent.jsonlFile,
      workingDirectory: agent.workingDirectory,
      projectDir: agent.projectDir,
      folderName: agent.folderName,
      providerId: agent.providerId,
      label: agent.label,
      teamName: agent.teamName,
      agentName: agent.agentName,
      isTeamLead: agent.isTeamLead,
      leadAgentId: agent.leadAgentId,
      teamUsesTmux: agent.teamUsesTmux,
      backgroundAgentToolIds:
        agent.backgroundAgentToolIds.size > 0 ? [...agent.backgroundAgentToolIds] : undefined,
    });
  }
  adapter.saveAgents(persisted);
}

export function restoreAgents(
  adapter: StateAdapter,
  nextAgentIdRef: { current: number },
  nextTerminalIndexRef: { current: number },
  store: AgentStateStore,
  knownJsonlFiles: Set<string>,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  jsonlPollTimers: Map<number, ReturnType<typeof setInterval>>,
  projectScanTimerRef: { current: ReturnType<typeof setInterval> | null },
  activeAgentIdRef: { current: number | null },
): void {
  const persisted = adapter.loadAgents();
  if (persisted.length === 0) return;

  const liveTerminals = vscode.window.terminals;
  const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
  const isMultiRoot = workspaceFolders.length > 1;
  let maxId = 0;
  let maxIdx = 0;
  let restoredProjectDir: string | null = null;

  // Whether this pass left any persisted entry unrestored for a reason that
  // could be transient (its terminal or JSONL file wasn't found -- see the
  // "deliberately NOT re-persisting" comment below for why this matters).
  let anyEntrySkippedThisPass = false;

  for (const p of persisted) {
    // Skip agents already in the map — prevents duplicate file watchers on re-entry
    // (webviewReady fires on every panel focus, re-calling restoreAgents each time)
    if (store.has(p.id)) {
      knownJsonlFiles.add(p.jsonlFile);
      continue;
    }

    // Background-spawn children (a leadAgentId but no teamName) are derived
    // state re-materialized by the 1s scan — never restored directly (also
    // skips stale entries written by older builds that persisted them). Not
    // counted as "skipped": persist() already excludes this derived state by
    // design (see AgentStateStore.persist()), so there's nothing to lose.
    if (p.leadAgentId !== undefined && !p.teamName) continue;

    let terminal: vscode.Terminal | undefined;
    const isExternal = p.isExternal ?? false;

    if (isExternal) {
      // External agents — restore if JSONL file still exists on disk
      try {
        if (!fs.existsSync(p.jsonlFile)) {
          anyEntrySkippedThisPass = true;
          continue;
        }
      } catch {
        anyEntrySkippedThisPass = true;
        continue;
      }
    } else {
      // Terminal agents — find matching terminal by name
      terminal = liveTerminals.find((t) => t.name === p.terminalName);
      if (!terminal) {
        anyEntrySkippedThisPass = true;
        continue;
      }
    }

    const providerId =
      p.providerId ?? inferProviderIdFromTranscriptPath(p.jsonlFile) ?? DEFAULT_PROVIDER_ID;
    // Drop already-persisted phantoms from a provider's bulk-import quirk (e.g.
    // Codex Desktop's history sync) -- they were never live sessions and would
    // otherwise resurrect on every restart even after the scanner stops
    // re-adopting new ones.
    if (isExternal && bundledProviders.get(providerId)?.isAdoptableGlobalSession?.(p.jsonlFile) === false) {
      continue;
    }
    const workingDirectory = p.workingDirectory ?? readTranscriptWorkingDirectory(p.jsonlFile);
    const owningFolder = workingDirectory
      ? workspaceFolders
          .filter(
            (folder) =>
              workingDirectory === folder.uri.fsPath ||
              workingDirectory.startsWith(folder.uri.fsPath + path.sep),
          )
          .sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0]
      : undefined;
    const folderName = workingDirectory
      ? (isMultiRoot ? owningFolder?.name : undefined) ?? path.basename(workingDirectory)
      : p.folderName;
    const restoredSessionId =
      readTranscriptSessionId(p.jsonlFile, providerId) ??
      p.sessionId ??
      path.basename(p.jsonlFile, '.jsonl');
    const agent: AgentState = {
      id: p.id,
      sessionId: restoredSessionId,
      terminalRef: terminal,
      isExternal,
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
      // Live spawn ids survive the reload so the 1s scan can re-adopt the
      // spawns' transcripts and the completion queue-op still matches.
      backgroundAgentToolIds: new Set(p.backgroundAgentToolIds ?? []),
      isWaiting: false,
      permissionSent: false,
      hadToolsInTurn: false,
      lastDataAt: 0,
      linesProcessed: 0,
      seenUnknownRecordTypes: new Set(),
      folderName,
      label: p.label,
      hookDelivered: false,
      contextTokens: 0,
      maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
      providerId,
      // Codex creates session ids itself. After VS Code restores a terminal by
      // name, that shell is not proof it is still attached to this session.
      needsTerminalResume: !isExternal && providerId === 'codex',
      // Reflects reality directly rather than guessing from providerId: an agent
      // with no transcript file to restore has no JSONL tailing regardless of CLI.
      hooksOnly: p.jsonlFile ? undefined : true,
      teamName: p.teamName,
      agentName: p.agentName,
      // A named agent is a teammate; never restore it as a lead (guards against
      // state persisted before linkTeammates stopped promoting teammates).
      isTeamLead: p.agentName ? undefined : p.isTeamLead,
      leadAgentId: p.leadAgentId,
      teamUsesTmux: p.teamUsesTmux,
      palette: p.palette,
      hueShift: p.hueShift,
    };

    assignPaletteIfNeeded(agent, store);
    store.set(p.id, agent);
    knownJsonlFiles.add(p.jsonlFile);
    if (isExternal) {
      console.log(
        `[Pixel Agents] Terminal: Agent ${p.id} - restored external → ${path.basename(p.jsonlFile)}`,
      );
    } else {
      console.log(
        `[Pixel Agents] Terminal: Agent ${p.id} - restored → terminal "${p.terminalName}"`,
      );
    }

    if (p.id > maxId) maxId = p.id;
    // Extract terminal index from name like "Claude Code #3"
    const match = p.terminalName.match(/#(\d+)$/);
    if (match) {
      const idx = parseInt(match[1], 10);
      if (idx > maxIdx) maxIdx = idx;
    }

    restoredProjectDir = p.projectDir;

    // Start file watching if JSONL exists, skipping to end of file
    try {
      if (fs.existsSync(p.jsonlFile)) {
        const stat = fs.statSync(p.jsonlFile);
        agent.fileOffset = stat.size;
        startFileWatching(
          p.id,
          p.jsonlFile,
          store,
          fileWatchers,
          pollingTimers,
          waitingTimers,
          permissionTimers,
        );
      } else {
        // Poll for the file to appear
        const pollTimer = setInterval(() => {
          try {
            if (fs.existsSync(agent.jsonlFile)) {
              console.log(`[Pixel Agents] Terminal: Agent ${p.id} - found JSONL file`);
              clearInterval(pollTimer);
              jsonlPollTimers.delete(p.id);
              const stat = fs.statSync(agent.jsonlFile);
              agent.fileOffset = stat.size;
              startFileWatching(
                p.id,
                agent.jsonlFile,
                store,
                fileWatchers,
                pollingTimers,
                waitingTimers,
                permissionTimers,
              );
            }
          } catch {
            /* file may not exist yet */
          }
        }, JSONL_POLL_INTERVAL_MS);
        jsonlPollTimers.set(p.id, pollTimer);
      }
    } catch {
      /* ignore errors during restore */
    }
  }

  // Restored terminal agents that receive no new data within the first few
  // seconds are NOT removed here. A previous heuristic used to dispose any
  // restored agent with `linesProcessed === 0` after a 10s grace period,
  // reasoning that a dead terminal restored by VS Code (Claude no longer
  // running in it) would never write new JSONL lines. But an agent that is
  // simply idle -- waiting on the user for its next prompt, the single most
  // common state right after a reload -- ALSO writes zero new lines in that
  // window, and the terminal itself is still genuinely alive. That false
  // positive silently and permanently erased live agents' identity from disk
  // (store.persist() inside removeAgent()), which is exactly what a user
  // should never see: a character must disappear only when the user closes
  // it via Pixel Agents (or VS Code closes its terminal for real).
  //
  // Genuinely dead terminals (the process actually exited) are already
  // caught reliably, without guessing from data flow, by the project
  // scanner's `terminal.exitStatus !== undefined` orphan cleanup
  // (server/src/fileWatcher.ts, started right below via ensureProjectScan)
  // and by the `onDidCloseTerminal` listener in PixelAgentsViewProvider.

  // Advance counters past restored IDs
  if (maxId >= nextAgentIdRef.current) {
    nextAgentIdRef.current = maxId + 1;
  }
  if (maxIdx >= nextTerminalIndexRef.current) {
    nextTerminalIndexRef.current = maxIdx + 1;
  }

  // Re-persist ONLY when nothing was skipped this pass. store.persist() does a
  // full overwrite from the live in-memory store (see AgentStateStore.persist()),
  // so persisting right after a pass that skipped an entry would permanently
  // erase that entry's name/palette/hueShift from vscode-state.json -- even
  // though the skip may be transient. On a full editor restart (quit and
  // reopen, not just Reload Window), VS Code repopulates vscode.window.terminals
  // asynchronously and is not guaranteed to have finished by the time this
  // first webviewReady-triggered restore runs: a terminal genuinely still
  // restoring (not yet gone) fails `liveTerminals.find` above just like a
  // truly-dead one would. Skipping the persist in that case costs nothing --
  // genuine removal (closing an agent via the UI, or the 10s-grace
  // dead-terminal cleanup right above) already persists correctly through
  // removeAgent() -- and it means a later restoreAgents() call (the next
  // webviewReady, e.g. the panel regaining focus once VS Code has finished
  // restoring terminals) still has the full list to try matching against.
  if (!anyEntrySkippedThisPass) {
    store.persist();
  }

  // Start project scan for /clear detection
  if (restoredProjectDir) {
    ensureProjectScan(
      restoredProjectDir,
      knownJsonlFiles,
      projectScanTimerRef,
      activeAgentIdRef,
      nextAgentIdRef,
      store,
      fileWatchers,
      pollingTimers,
      waitingTimers,
      permissionTimers,
      () => store.persist(),
    );
  }
}

export function sendExistingAgents(
  agents: AgentStateStore,
  adapter: StateAdapter,
  webview: vscode.Webview | undefined,
): void {
  if (!webview) return;
  const agentIds: number[] = [];
  for (const id of agents.keys()) {
    agentIds.push(id);
  }
  agentIds.sort((a, b) => a - b);

  // Seats are the canonical placement record. Palette/hue are duplicated in
  // AgentState so the initial agentCreated event is also accurate; merge the
  // two here to restore older state files that only have one of the records.
  const savedSeats = adapter.loadSeats();
  const agentMeta: Record<number, { palette?: number; hueShift?: number; seatId?: string }> = {};

  // Include folderName, isExternal, and providerId per agent
  const folderNames: Record<number, string> = {};
  const externalAgents: Record<number, boolean> = {};
  const providerIds: Record<number, string> = {};
  const labels: Record<number, string> = {};
  const terminalAvailability: Record<number, boolean> = {};
  for (const [id, agent] of agents) {
    const saved = savedSeats[id];
    agentMeta[id] = {
      palette: saved?.palette ?? agent.palette,
      hueShift: saved?.hueShift ?? agent.hueShift,
      seatId: saved?.seatId,
    };
    if (agent.folderName) {
      folderNames[id] = agent.folderName;
    }
    if (agent.isExternal) {
      externalAgents[id] = true;
    }
    if (agent.providerId) {
      providerIds[id] = agent.providerId;
    }
    if (agent.label) {
      labels[id] = agent.label;
    }
    terminalAvailability[id] = canOpenAgentTerminal(agent, agents);
  }
  console.log(
    `[Pixel Agents] sendExistingAgents: agents=${JSON.stringify(agentIds)}, meta=${JSON.stringify(agentMeta)}`,
  );

  webview.postMessage({
    type: 'existingAgents',
    agents: agentIds,
    agentMeta,
    folderNames,
    externalAgents,
    providerIds,
    labels,
    terminalAvailability,
  });
  // Note: sendCurrentAgentStatuses is called separately AFTER layoutLoaded
  // so that agentStatus/agentToolStart messages arrive after characters are created.
}

export function sendCurrentAgentStatuses(
  agents: AgentStateStore,
  webview: vscode.Webview | undefined,
): void {
  if (!webview) return;
  resendAgentActivity((msg) => webview.postMessage(msg), agents);
}

export function sendLayout(
  webview: vscode.Webview | undefined,
  defaultLayout?: Record<string, unknown> | null,
): void {
  if (!webview) return;
  const result = loadLayout(defaultLayout);
  webview.postMessage({
    type: 'layoutLoaded',
    layout: result?.layout ?? null,
    wasReset: result?.wasReset ?? false,
  });
}
