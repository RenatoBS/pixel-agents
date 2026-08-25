/**
 * Session Detection: Dual-Mode Architecture
 *
 * HOOKS MODE (preferred): Claude Code Hooks API delivers instant, reliable events
 * for session lifecycle (SessionStart, SessionEnd, Stop, PermissionRequest, etc.).
 * When hooks work, per-agent heuristic timers and terminal adoption scans are
 * suppressed. The hookDelivered flag per agent and hooksEnabledRef globally
 * control the switch.
 *
 * HEURISTIC MODE (fallback): For environments without hooks (other providers,
 * hooks disabled, older Claude versions). Uses:
 * - Per-agent 500ms JSONL polling for tool activity and /clear detection
 * - 1s main scanner for terminal adoption
 * - 30s stale check for orphaned external agents
 * - Multiple dismissal systems to prevent re-adoption races
 *
 * EXTERNAL SESSION DISCOVERY: The 3s external scanner runs in both hooks and
 * heuristic modes because not every JSONL producer emits Claude Code hooks.
 *
 * JSONL POLLING (always active): readNewLines + processTranscriptLine run in both
 * modes. They provide tool content (status text, animations) that hooks don't carry.
 * Only their timer logic (permission 7s, text-idle 5s) is suppressed by hookDelivered.
 */
import * as fs from 'fs';
import * as path from 'path';
import type * as vscode from 'vscode';

const debug = process.env.PIXEL_AGENTS_DEBUG !== '0';

import type { HookProvider } from '../../core/src/provider.js';
import type { TeamProvider } from '../../core/src/teamProvider.js';
import type { ITerminalAdapter } from '../../core/src/terminalAdapter.js';
import * as agentCandidates from './agentCandidates.js';
import type { AgentStateStore } from './agentStateStore.js';
import {
  CLEAR_IDLE_THRESHOLD_MS,
  DEFAULT_MAX_CONTEXT_TOKENS,
  EXTERNAL_ACTIVE_THRESHOLD_MS,
  EXTERNAL_SCAN_INTERVAL_MS,
  EXTERNAL_STALE_CHECK_INTERVAL_MS,
  FILE_WATCHER_POLL_INTERVAL_MS,
  GLOBAL_SCAN_ACTIVE_MAX_AGE_MS,
  GLOBAL_SCAN_ACTIVE_MIN_SIZE,
  PROJECT_SCAN_INTERVAL_MS,
} from './constants.js';
import { seedContextUsage } from './contextUsage.js';
import type { DismissalTracker } from './dismissalTracker.js';
import { assignPaletteIfNeeded } from './paletteAssigner.js';
import { PathSet, pathsMatch, toPathKey } from './pathKey.js';
import type { SubagentWatch } from './subagentWatch.js';
import { cancelPermissionTimer, cancelWaitingTimer, clearAgentActivity } from './timerManager.js';
import { getHookProvider, processTranscriptLine } from './transcriptParser.js';
import {
  readTranscriptSessionId,
  readTranscriptWorkingDirectory,
} from './transcriptWorkingDirectory.js';
import type { AgentState } from './types.js';

/** Dismissal tracker instance. Set once at startup via setDismissalTracker().
 *  Replaces the former module-global dismissedJsonlFiles, clearDismissedFiles,
 *  seededMtimes, and pendingClearFiles Maps/Sets. */
let dismissalTracker: DismissalTracker | null = null;

/** Register the DismissalTracker instance. Called from PixelAgentsViewProvider at startup. */
export function setDismissalTracker(tracker: DismissalTracker): void {
  dismissalTracker = tracker;
}

/** Get the active DismissalTracker (for PixelAgentsViewProvider direct access).
 *
 * @public
 */
export function getDismissalTracker(): DismissalTracker | null {
  return dismissalTracker;
}

/** Terminal adapter for matching terminals to agents. Set once at startup. */
let terminalAdapter: ITerminalAdapter | null = null;

/** Register the terminal adapter (VS Code terminals, standalone = null). */
export function setTerminalAdapter(adapter: ITerminalAdapter): void {
  terminalAdapter = adapter;
}

/** Agent removal callback. Injected by PixelAgentsViewProvider to avoid a
 *  server/src/ → src/ back-import on agentManager.ts. The ViewProvider closure
 *  captures the store and timer Maps, so only the agent ID is needed. */
let agentRemovalCallback: ((id: number) => void) | null = null;

/** Register the agent removal callback. Called by PixelAgentsViewProvider. */
export function setAgentRemovalCallback(cb: typeof agentRemovalCallback): void {
  agentRemovalCallback = cb;
}

/** Agent detach callback (AgentRuntime.detachAgent) -- for a terminal/process
 *  that died or a JSONL transcript that disappeared on its own, none of which
 *  is a user decision to close the character. Distinct from
 *  agentRemovalCallback: detach keeps the agent's identity (in the store,
 *  on disk); it never deletes anything. */
let agentDetachCallback: ((id: number) => void) | null = null;

/** Register the agent detach callback. Called by AgentRuntime. */
export function setAgentDetachCallback(cb: typeof agentDetachCallback): void {
  agentDetachCallback = cb;
}

/** Dependencies for per-agent /clear detection in readNewLines polling.
 *  Set once by ensureProjectScan; used by startFileWatching's poll loop. */
let clearDetectionDeps: {
  projectDir: string;
  knownJsonlFiles: Set<string>;
  activeAgentIdRef: { current: number | null };
  fileWatchers: Map<number, fs.FSWatcher>;
  pollingTimers: Map<number, ReturnType<typeof setInterval>>;
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>;
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>;
  persistAgents: () => void;
} | null = null;

export function startFileWatching(
  agentId: number,
  _filePath: string,
  agents: AgentStateStore,
  _fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
): void {
  // Every watched agent passes through here, so this is the one place that can
  // give an agent adopted or restored mid-session a context gauge without
  // replaying its whole transcript.
  seedContextUsage(agentId, agents, getHookProvider(agents.get(agentId)?.providerId));

  // Single polling approach: reliable on all platforms (macOS, Linux, WSL2, Windows).
  // Previously used triple-redundant fs.watch + fs.watchFile + setInterval, but
  // fs.watch is unreliable on macOS/WSL2 and the redundancy created 3 timers per
  // agent doing synchronous I/O. The manual poll at 500ms is fast enough for a
  // pixel art visualization and works everywhere.
  const interval = setInterval(() => {
    if (!agents.has(agentId)) {
      clearInterval(interval);
      return;
    }
    const agent = agents.get(agentId)!;
    const prevOffset = agent.fileOffset;
    readNewLines(agentId, agents, waitingTimers, permissionTimers);

    // HEURISTIC FALLBACK: Per-agent /clear detection (skipped when hooks handle sessions).
    // When hooks are active, SessionEnd+SessionStart handle /clear reliably.
    if (
      !agent.hookDelivered &&
      clearDetectionDeps &&
      agent.fileOffset === prevOffset &&
      agent.terminalRef &&
      !agent.isExternal &&
      ![...agents.values()].some((a) => a.isExternal) &&
      agent.linesProcessed > 0 &&
      clearDetectionDeps.activeAgentIdRef.current === agentId &&
      Date.now() - agent.lastDataAt > CLEAR_IDLE_THRESHOLD_MS
    ) {
      const deps = clearDetectionDeps;
      try {
        const dirFiles = fs
          .readdirSync(deps.projectDir)
          .filter((f) => f.endsWith('.jsonl'))
          .map((f) => path.join(deps.projectDir, f));
        // Find the first untracked, non-dismissed file NOT already in knownJsonlFiles.
        // knownJsonlFiles blocks seeded files (startup) and adopted files.
        // dismissedJsonlFiles blocks old files from previous /clears.
        // The main scanner does NOT add non-adopted files to knownJsonlFiles,
        // so /clear files remain findable here.
        for (const file of dirFiles) {
          if (deps.knownJsonlFiles.has(file)) continue;
          if (dismissalTracker!.isDismissed(file)) continue;
          let tracked = false;
          for (const a of agents.values()) {
            if (pathsMatch(a.jsonlFile, file)) {
              tracked = true;
              break;
            }
          }
          if (tracked) continue;
          // Content-based /clear detection: only claim files with the /clear command
          // record. Dropped "last-prompt" check because it also appears in --resume
          // sessions. "/clear</command-name>" is specific to /clear (~1.5KB in file).
          try {
            const buf = Buffer.alloc(8192);
            const fd = fs.openSync(file, 'r');
            const bytesRead = fs.readSync(fd, buf, 0, 8192, 0);
            fs.closeSync(fd);
            if (!buf.toString('utf-8', 0, bytesRead).includes('/clear</command-name>')) continue;
          } catch {
            continue;
          }
          // Found a /clear file (has last-prompt) → claim it
          deps.knownJsonlFiles.add(file);
          console.log(
            `[Pixel Agents] Watcher: Agent ${agentId} - /clear detected, reassigning to ${path.basename(file)}`,
          );
          reassignAgentToFile(
            agentId,
            file,
            agents,
            deps.fileWatchers,
            deps.pollingTimers,
            deps.waitingTimers,
            deps.permissionTimers,
            deps.persistAgents,
          );
          break; // Only claim one file per poll
        }
      } catch {
        /* ignore dir read errors */
      }
    }
  }, FILE_WATCHER_POLL_INTERVAL_MS);
  pollingTimers.set(agentId, interval);
}

export function readNewLines(
  agentId: number,
  agents: AgentStateStore,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
): void {
  const agent = agents.get(agentId);
  if (!agent) return;
  try {
    const stat = fs.statSync(agent.jsonlFile);
    if (stat.size <= agent.fileOffset) return;

    // Cap single read at 64KB to prevent blocking on massive JSONL dumps.
    // Remaining data will be picked up on the next poll cycle.
    const MAX_READ_BYTES = 65536;
    const bytesToRead = Math.min(stat.size - agent.fileOffset, MAX_READ_BYTES);
    const buf = Buffer.alloc(bytesToRead);
    const fd = fs.openSync(agent.jsonlFile, 'r');
    fs.readSync(fd, buf, 0, buf.length, agent.fileOffset);
    fs.closeSync(fd);
    agent.fileOffset += bytesToRead;

    const text = agent.lineBuffer + buf.toString('utf-8');
    const lines = text.split('\n');
    agent.lineBuffer = lines.pop() || '';

    const hasLines = lines.some((l) => l.trim());
    if (hasLines) {
      // New data arriving — cancel timers (data flowing means agent is still active).
      // When hooks are active, don't clear permission state here — the hook gave us a
      // definitive signal that permission is needed. Only a new user prompt or tool_result
      // (processed in transcriptParser) should clear it.
      cancelWaitingTimer(agentId, waitingTimers);
      cancelPermissionTimer(agentId, permissionTimers);
      if (agent.permissionSent && !agent.hookDelivered && !agent.leadAgentId) {
        agent.permissionSent = false;
        agents.broadcast({ type: 'agentToolPermissionClear', id: agentId });
      }
    }

    for (const line of lines) {
      if (!line.trim()) continue;
      processTranscriptLine(agentId, line, agents, waitingTimers, permissionTimers);
    }
  } catch (e) {
    // ENOENT is expected for hook-detected agents where the JSONL file hasn't been created yet
    if (e instanceof Error && 'code' in e && (e as NodeJS.ErrnoException).code === 'ENOENT') return;
    console.log(`[Pixel Agents] Watcher: Agent ${agentId} - read error: ${e}`);
  }
}

// Track all project directories to scan (supports multi-root workspaces)
const trackedProjectDirs = new Set<string>();
/** Provider that owns each tracked directory. A date-partitioned Codex
 * directory and a flat Claude directory need different transcript semantics. */
const trackedProjectDirProviderIds = new Map<string, string>();

function providerIdForTrackedProjectDir(dir: string): string | undefined {
  const exact = trackedProjectDirProviderIds.get(dir);
  if (exact) return exact;
  for (const [tracked, providerId] of trackedProjectDirProviderIds) {
    if (pathsMatch(tracked, dir)) return providerId;
  }
  return undefined;
}

/** Check if a project dir is tracked by the workspace scanner. */
export function isTrackedProjectDir(dir: string): boolean {
  if (trackedProjectDirs.has(dir)) return true;
  // Case-insensitive fallback for Windows (drive letter casing: c:\ vs C:\)
  for (const tracked of trackedProjectDirs) {
    if (pathsMatch(tracked, dir)) return true;
  }
  return false;
}

/** Raw workspace/cwd paths currently open in this process (NOT provider-specific
 *  storage dirs -- those live in trackedProjectDirs above). A provider whose
 *  getSessionDirs() collapses every workspace into the same storage directory
 *  (Codex: sessionDirsAreWorkspaceScoped === false, partitions by date instead
 *  of by project) makes isTrackedProjectDir() true for that provider's sessions
 *  regardless of which workspace they actually came from -- once ANY Codex
 *  session has been scanned once, the shared date directory is "tracked" for
 *  the rest of the process, and every other Codex session on the machine that
 *  day passes the same check. isTrackedWorkspacePath() checks the session's own
 *  cwd against the workspaces this process actually has open instead. */
const trackedWorkspacePaths = new PathSet();

/** Register a raw workspace/cwd path as tracked -- distinct from the
 *  provider-storage dirs ensureProjectScan() registers in trackedProjectDirs. */
export function trackWorkspacePath(dir: string): void {
  trackedWorkspacePaths.add(dir);
}

/** True when `cwd` is a tracked workspace path, or a subdirectory of one (a
 *  session can run from a subfolder of the open workspace root). Used instead
 *  of isTrackedProjectDir() for providers whose storage directory isn't
 *  workspace-scoped -- see HookProvider.sessionDirsAreWorkspaceScoped. */
export function isTrackedWorkspacePath(cwd: string): boolean {
  if (trackedWorkspacePaths.has(cwd)) return true;
  const key = toPathKey(cwd);
  // PathSet iterates canonical keys, not the original spellings (see its class doc).
  for (const tracked of trackedWorkspacePaths) {
    if (key.startsWith(tracked + path.sep)) return true;
  }
  return false;
}

/**
 * Seed a project directory's known files and register it for periodic scanning.
 * Can be called multiple times with different directories — all will be scanned
 * by the single shared interval timer.
 */
export function ensureProjectScan(
  projectDir: string,
  knownJsonlFiles: Set<string>,
  projectScanTimerRef: { current: ReturnType<typeof setInterval> | null },
  activeAgentIdRef: { current: number | null },
  nextAgentIdRef: { current: number },
  agents: AgentStateStore,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,

  persistAgents: () => void,
  _onAgentCreated?: (agent: AgentState) => void,
  hooksEnabledRef?: { current: boolean },
  providerId?: string,
): void {
  // Set deps for per-agent /clear detection (only on first call)
  if (!clearDetectionDeps) {
    clearDetectionDeps = {
      projectDir,
      knownJsonlFiles,
      activeAgentIdRef,
      fileWatchers,
      pollingTimers,
      waitingTimers,
      permissionTimers,
      persistAgents,
    };
  }

  // Seed only workspace-scoped directories. Codex returns a date directory
  // containing every workspace's sessions; seeding it would mark all those
  // sessions "known" before Watch All Sessions can discover them.
  if (getFileWatcherHookProvider(providerId)?.sessionDirsAreWorkspaceScoped !== false) {
    for (const f of listWorkspaceTranscripts(projectDir, providerId)) {
      // Seed all files and track mtime. External scanner detects --resume
      // by comparing current mtime to seeded mtime (changed = new writes).
      knownJsonlFiles.add(f);
      try {
        const stat = fs.statSync(f);
        dismissalTracker!.seedMtime(f, stat.mtimeMs);
      } catch {
        /* ignore */
      }
    }
  }

  // Register for periodic scanning
  trackedProjectDirs.add(projectDir);
  if (providerId) trackedProjectDirProviderIds.set(projectDir, providerId);

  // Start the shared timer only once
  if (projectScanTimerRef.current) return;
  projectScanTimerRef.current = setInterval(() => {
    // Teammate scanning runs in BOTH modes (hooks + heuristic).
    // In hooks mode, SubagentStart triggers immediate scanning, but the periodic
    // fallback catches teammates that hooks missed (e.g. hook arrived before JSONL).
    scanAllTeammateFiles(
      nextAgentIdRef,
      agents,
      fileWatchers,
      pollingTimers,
      waitingTimers,
      permissionTimers,
      persistAgents,
    );

    // Check team config files to detect dismissed teammates (authoritative source
    // of truth for team membership). Removes teammates no longer in members list.
    const toRemove = scanTeamConfigsForRemovals(agents);
    for (const id of toRemove) {
      teammateRemovalCallback?.(id);
    }

    // When hooks are active, SessionStart handles new file detection.
    if (hooksEnabledRef?.current) return;

    for (const dir of trackedProjectDirs) {
      scanForNewJsonlFiles(
        dir,
        knownJsonlFiles,
        activeAgentIdRef,
        nextAgentIdRef,
        agents,
        fileWatchers,
        pollingTimers,
        waitingTimers,
        permissionTimers,
        persistAgents,
        undefined,
        providerIdForTrackedProjectDir(dir),
      );
    }
  }, PROJECT_SCAN_INTERVAL_MS);
}

export function scanForNewJsonlFiles(
  projectDir: string,
  knownJsonlFiles: Set<string>,
  activeAgentIdRef: { current: number | null },
  nextAgentIdRef: { current: number },
  agents: AgentStateStore,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,

  persistAgents: () => void,
  onAgentCreated?: (agent: AgentState) => void,
  providerId?: string,
): void {
  const files = listWorkspaceTranscripts(projectDir, providerId);
  if (files.length === 0) return;

  for (const file of files) {
    if (knownJsonlFiles.has(file)) continue;

    // Main scanner does NOT do /clear detection. /clear is handled per-agent
    // in startFileWatching's poll loop (500ms, requires CURRENT terminal focus).
    // Only add to knownJsonlFiles when the file is CLAIMED (terminal adopted).
    // Non-adopted files stay OUT of knownJsonlFiles so the per-agent /clear
    // check can find them when the idle check passes (up to 5s later).

    // Try to adopt the focused terminal when its name belongs to the provider
    // that owns this transcript directory.
    // Cast to vscode.Terminal because the adapter returns the real object at runtime;
    // the TerminalHandle type is the minimal interface for the adapter contract.
    const activeTerminal = terminalAdapter?.activeTerminal() as vscode.Terminal | undefined;
    const defaultProvider = getFileWatcherHookProvider(providerId);
    if (
      activeTerminal &&
      defaultProvider?.terminalNamePrefix &&
      activeTerminal.name.startsWith(defaultProvider.terminalNamePrefix)
    ) {
      let owned = false;
      for (const agent of agents.values()) {
        if (agent.terminalRef === activeTerminal) {
          owned = true;
          break;
        }
      }
      if (!owned) {
        knownJsonlFiles.add(file); // Claimed by terminal adoption
        adoptTerminalForFile(
          activeTerminal,
          file,
          projectDir,
          nextAgentIdRef,
          agents,
          activeAgentIdRef,
          fileWatchers,
          pollingTimers,
          waitingTimers,
          permissionTimers,
          persistAgents,
          onAgentCreated,
          providerId,
        );
      } else {
        // Active terminal is owned -- scan for untracked Claude-named terminals.
        // Only adopt terminals with TERMINAL_NAME_PREFIX to avoid grabbing
        // pre-existing shells ("zsh", "bash") for /clear files.
        for (const terminal of (terminalAdapter?.allTerminals() ?? []) as vscode.Terminal[]) {
          if (
            !defaultProvider?.terminalNamePrefix ||
            !terminal.name.startsWith(defaultProvider.terminalNamePrefix)
          )
            continue;
          let owned = false;
          for (const agent of agents.values()) {
            if (agent.terminalRef === terminal) {
              owned = true;
              break;
            }
          }
          if (!owned) {
            knownJsonlFiles.add(file); // Claimed by terminal adoption
            adoptTerminalForFile(
              terminal,
              file,
              projectDir,
              nextAgentIdRef,
              agents,
              activeAgentIdRef,
              fileWatchers,
              pollingTimers,
              waitingTimers,
              permissionTimers,
              persistAgents,
              onAgentCreated,
              providerId,
            );
            break;
          }
        }
      }
    }
  }

  // A terminal whose process exited on its own never affects the character's
  // identity -- only detach it (skip external agents, which have no terminal).
  for (const [id, agent] of agents) {
    if (agent.isExternal) continue;
    if (agent.terminalRef && agent.terminalRef.exitStatus !== undefined) {
      console.log(`[Pixel Agents] Watcher: Agent ${id} - terminal closed, detaching (identity kept)`);
      agentDetachCallback?.(id);
    }
  }
}

function adoptTerminalForFile(
  terminal: vscode.Terminal,
  jsonlFile: string,
  projectDir: string,
  nextAgentIdRef: { current: number },
  agents: AgentStateStore,
  activeAgentIdRef: { current: number | null },
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,

  persistAgents: () => void,
  onAgentCreated?: (agent: AgentState) => void,
  providerId?: string,
): void {
  const id = nextAgentIdRef.current++;
  const sessionId = readTranscriptSessionId(jsonlFile, providerId) ?? path.basename(jsonlFile, '.jsonl');
  // Skip to end of file -- adopted terminals show live activity only, not replay history
  let fileOffset = 0;
  try {
    const stat = fs.statSync(jsonlFile);
    fileOffset = stat.size;
  } catch {
    /* start from beginning if stat fails */
  }
  const agent: AgentState = {
    id,
    sessionId,
    terminalRef: terminal,
    isExternal: false,
    projectDir,
    jsonlFile,
    fileOffset,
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
    hookDelivered: false,
    contextTokens: 0,
    maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
    providerId,
  };

  assignPaletteIfNeeded(agent, agents);
  agents.set(id, agent);
  activeAgentIdRef.current = id;
  persistAgents();
  onAgentCreated?.(agent);

  console.log(
    `[Pixel Agents] Watcher: Agent ${id} - adopted terminal "${terminal.name}" for ${path.basename(jsonlFile)}`,
  );

  startFileWatching(
    id,
    jsonlFile,
    agents,
    fileWatchers,
    pollingTimers,
    waitingTimers,
    permissionTimers,
  );
  readNewLines(id, agents, waitingTimers, permissionTimers);
}

// ── Lead + Teammates support (provider-driven) ──

/** Known teammate JSONL files (prevents re-adoption). */
const knownTeammateFiles = new Set<string>();

/** Callback to remove a teammate agent when detected as dismissed via team config. */
let teammateRemovalCallback: ((teammateAgentId: number) => void) | null = null;

/** Team provider: supplies all CLI-specific paths, parsers, and tool names.
 *  Set once at startup via setTeamProvider(). Module functions assume it's set
 *  by the time they're called. */
let teamProvider: TeamProvider | null = null;

/** Registry of HookProviders (one per CLI), keyed by provider id. Supplies non-team
 *  capabilities fileWatcher needs (terminal name matching, all-session roots for
 *  global discovery, etc.). Set once at startup via setHookProviders(). */
let hookProviders: ReadonlyMap<string, HookProvider> = new Map();

/** Resolve a provider by id, falling back to the first-registered provider only
 *  for legacy scanner call sites with no provider identity at all. A SET
 *  providerId that doesn't match any registered provider resolves to
 *  `undefined` -- see the matching note on transcriptParser's resolveProvider(). */
function getFileWatcherHookProvider(providerId?: string): HookProvider | undefined {
  if (providerId) {
    return hookProviders.get(providerId);
  }
  return hookProviders.values().next().value;
}

/** Transcripts in a workspace session directory. Uses the provider's nested
 *  listing when present (Cursor: `<dir>/<uuid>/<uuid>.jsonl`); otherwise
 *  `*.jsonl` in the directory's first level (Claude). */
function listWorkspaceTranscripts(projectDir: string, providerId?: string): string[] {
  const listed = getFileWatcherHookProvider(providerId)?.listWorkspaceSessions?.(projectDir);
  if (listed) return listed;
  try {
    return fs
      .readdirSync(projectDir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => path.join(projectDir, f));
  } catch {
    return [];
  }
}

/** Agent Teams (and background-agent classification) are Claude-only today,
 *  but `teamProvider` (set via setTeamProvider) is a single process-wide
 *  singleton -- it doesn't know which agent it's being asked about. Scan
 *  functions must check the AGENT's own resolved provider against it
 *  explicitly, or a non-Claude agent (e.g. Codex, whose provider sets no
 *  subagentToolNames/`.team` of its own) would get Claude's teammate
 *  discovery run against its transcript the moment its `providerId` is
 *  missing/stale, minting a Claude-flavored teammate character for a Codex
 *  session and feeding claude-shaped transcript parsing into its summary. */
function agentUsesTeamProvider(agent: AgentState | undefined): boolean {
  if (!agent || !teamProvider) return false;
  return getFileWatcherHookProvider(agent.providerId)?.id === teamProvider.providerId;
}

/** Register the callback used to remove teammates detected as dismissed via team config polling. */
export function setTeammateRemovalCallback(cb: (teammateAgentId: number) => void): void {
  teammateRemovalCallback = cb;
}

/** Callback that registers a teammate's OWN session with the hook router.
 *  Only invoked for teammates that run independent sessions (new-style implicit
 *  teams); inline teammates share the lead's session and are never registered. */
let teammateRegisterCallback: ((sessionId: string, agentId: number) => void) | null = null;

/** Register the callback used to route an own-session teammate's hook events to it. */
export function setTeammateRegisterCallback(
  cb: (sessionId: string, agentId: number) => void,
): void {
  teammateRegisterCallback = cb;
}

/** Register the TeamProvider that describes the active CLI's Lead+Teammates pattern. */
export function setTeamProvider(provider: TeamProvider): void {
  teamProvider = provider;
}

/** Shadow-store watcher for UNNAMED background spawns (sub-agents). Owned by
 *  AgentRuntime; registered once at startup. When unset (tests wiring only the
 *  scanners), unnamed spawns are simply not watched. */
let subagentWatch: SubagentWatch | null = null;

/** Register the SubagentWatch that mirrors unnamed background spawns' transcripts. */
export function setSubagentWatch(watch: SubagentWatch | null): void {
  subagentWatch = watch;
}

/** Register the bundled HookProviders (Claude, Cursor, Codex, ...), keyed by id. */
export function setHookProviders(providers: ReadonlyMap<string, HookProvider>): void {
  hookProviders = providers;
}

/**
 * Resolves an external agent's `cwd`/`projectDir` to its `WorkspaceFolder.name` —
 * the label the Areas UI keys on. Registered by the VS Code adapter; unset in
 * standalone, which falls back to basename.
 */
export type FolderNameResolver = (ctx: { cwd?: string; projectDir?: string }) => string | undefined;

let folderNameResolver: FolderNameResolver | null = null;

/** Register the host's cwd/projectDir → WorkspaceFolder.name resolver (VS Code only). */
export function setFolderNameResolver(resolver: FolderNameResolver): void {
  folderNameResolver = resolver;
}

/**
 * Scan the provider's teammate transcripts for a given lead session.
 * Each teammate gets its own independent agent (positive ID) with file watching.
 *
 * Called from two paths:
 * 1. Hooks-triggered (immediate): onTeammateDetected callback from SubagentStart
 * 2. Periodic fallback: ensureProjectScan timer (heuristic mode)
 */
export function scanForTeammateFiles(
  projectDir: string,
  sessionId: string,
  parentAgentId: number,
  nextAgentIdRef: { current: number },
  agents: AgentStateStore,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,

  persistAgents: () => void,
  onAgentCreated?: (agent: AgentState) => void,
): void {
  if (!teamProvider) return;
  const parentAgent = agents.get(parentAgentId);
  if (!agentUsesTeamProvider(parentAgent)) return;
  // teamName lets the provider also find new-style teammates: independent
  // top-level sessions tagged with the team, not files under the lead's dir.
  const teammates = teamProvider.discoverTeammates(projectDir, sessionId, parentAgent?.teamName);

  const parentLiveSpawnIds = parentAgent ? liveSpawnToolIds(parentAgent) : null;
  for (const { jsonlPath: file, teammateName, sessionId: ownSessionId, toolUseId } of teammates) {
    // Live-spawn sidecars (they carry the lead's spawn toolUseId) belong to
    // scanForBackgroundAgentFiles, which classifies them by name: named
    // background -> teammate, everything else -> watched sub-agent. Adopting
    // them here would race that classification and mint a spurious teammate.
    if (toolUseId && parentLiveSpawnIds?.has(toolUseId)) continue;
    if (knownTeammateFiles.has(file)) continue;

    // Also check if any existing agent already tracks this file
    let alreadyTracked = subagentWatch?.isWatching(file) ?? false;
    for (const a of agents.values()) {
      if (pathsMatch(a.jsonlFile, file)) {
        alreadyTracked = true;
        break;
      }
    }
    if (alreadyTracked) continue;

    knownTeammateFiles.add(file);

    // Deduplicate by teammate name per parent: if we already have a live agent
    // with the same name for this parent, reassign it to the new JSONL file
    // (Claude may restart a teammate, creating a new .jsonl for the same role).
    let existingTeammate: AgentState | undefined;
    for (const a of agents.values()) {
      if (a.leadAgentId === parentAgentId && a.agentName === teammateName) {
        existingTeammate = a;
        break;
      }
    }
    if (existingTeammate) {
      if (debug)
        console.log(
          `[Pixel Agents] Teammate "${teammateName}" already exists (Agent ${existingTeammate.id}), reassigning to ${path.basename(file)}`,
        );
      // Reassign to new JSONL file -- stop old polling, start new
      const oldTimer = pollingTimers.get(existingTeammate.id);
      if (oldTimer) clearInterval(oldTimer);
      pollingTimers.delete(existingTeammate.id);
      existingTeammate.jsonlFile = file;
      existingTeammate.fileOffset = 0;
      existingTeammate.lineBuffer = '';
      existingTeammate.lastDataAt = Date.now();
      existingTeammate.linesProcessed = 0;
      existingTeammate.isWaiting = false;
      existingTeammate.teamUsesTmux = parentAgent?.teamUsesTmux;
      existingTeammate.providerId ??= parentAgent?.providerId;
      existingTeammate.workingDirectory ??= parentAgent?.workingDirectory;
      if (ownSessionId && existingTeammate.sessionId !== ownSessionId) {
        existingTeammate.sessionId = ownSessionId;
        teammateRegisterCallback?.(ownSessionId, existingTeammate.id);
      }
      startFileWatching(
        existingTeammate.id,
        file,
        agents,
        fileWatchers,
        pollingTimers,
        waitingTimers,
        permissionTimers,
      );
      readNewLines(existingTeammate.id, agents, waitingTimers, permissionTimers);
      continue;
    }

    const id = nextAgentIdRef.current++;
    // Read from start -- teammate JSONL is usually small and we want full tool history
    // New-style teammates carry their own session id; inline teammates share the lead's.
    const agent: AgentState = {
      id,
      sessionId: ownSessionId ?? sessionId,
      terminalRef: undefined,
      isExternal: true,
      workingDirectory: parentAgent?.workingDirectory,
      projectDir,
      jsonlFile: file,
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
      // Keep hookDelivered false: teammates need JSONL-based tool tracking
      // (agentToolStart messages). Permission events are routed from the lead's
      // hooks via handlePermissionRequest forwarding.
      hookDelivered: false,
      lastDataAt: Date.now(),
      linesProcessed: 0,
      seenUnknownRecordTypes: new Set(),
      contextTokens: 0,
      maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
      // A teammate is part of its Lead's CLI session, so it must retain the
      // Lead's provider identity instead of falling back to Claude in the UI.
      providerId: parentAgent?.providerId,
      // Agent Teams fields
      agentName: teammateName,
      leadAgentId: parentAgentId,
      teamName: parentAgent?.teamName,
      teamUsesTmux: parentAgent?.teamUsesTmux,
    };

    if (parentAgent?.palette !== undefined) {
      agent.palette = parentAgent.palette;
      agent.hueShift = parentAgent.hueShift ?? 0;
    } else {
      assignPaletteIfNeeded(agent, agents);
    }
    agents.set(id, agent);
    persistAgents();

    console.log(
      `[Pixel Agents] Teammate detected: "${teammateName}" (Agent ${id}) for parent Agent ${parentAgentId} (${path.basename(file)})`,
    );

    // Own-session teammates get registered so their hook events route directly
    // to them. Inline teammates share the lead's session and must NOT be
    // registered -- they would overwrite the lead in the session router.
    if (ownSessionId) {
      teammateRegisterCallback?.(ownSessionId, id);
    }

    onAgentCreated?.(agent);

    startFileWatching(
      id,
      file,
      agents,
      fileWatchers,
      pollingTimers,
      waitingTimers,
      permissionTimers,
    );
    readNewLines(id, agents, waitingTimers, permissionTimers);
  }
}

/** All of a lead's LIVE spawn tool ids: background spawns (kept alive past
 *  their tool_result, until the completion queue-operation) plus still-open
 *  foreground spawn tools (Agent run_in_background:false — same sidecar shape
 *  on current harnesses, closes with its tool_result). Sidecars matching any
 *  of these belong to the background-agent flow, not teammate discovery. */
function liveSpawnToolIds(lead: AgentState): Set<string> {
  const ids = new Set(lead.backgroundAgentToolIds);
  const provider = getFileWatcherHookProvider(lead.providerId);
  for (const toolId of lead.activeToolIds) {
    const toolName = lead.activeToolNames.get(toolId);
    if (toolName && provider?.subagentToolNames.has(toolName)) {
      ids.add(toolId);
    }
  }
  return ids;
}

/**
 * Classify background spawns (teams OFF) by their sidecar `name`.
 *
 * When a lead's Agent tool_result reports an async launch ("Async agent
 * launched successfully"), the spawned agent runs in-process with its
 * transcript under `<projectDir>/<leadSessionId>/subagents/` and a sidecar
 * carrying agentType/description/toolUseId (+ `name` when the spawn was
 * named) — but NO team registry anywhere, so the teammate flow never engages
 * on its own. Per the domain model (CONTEXT.md) the name is the sole
 * classifier:
 *
 * - NAMED spawn → Teammate: its own seated character, named from the sidecar
 *   `name`; the spawner becomes its Lead (derived team — no teamName is set,
 *   so team-config polling stays away).
 * - UNNAMED spawn → Sub-agent: the transient Subtask character stays, and the
 *   spawn's transcript is watched in the SHADOW store so its live activity
 *   reaches the sub-character via subagentToolStart/Done translation.
 *
 * The anti-spurious gate is the sidecar's toolUseId matching one of the
 * lead's LIVE backgroundAgentToolIds (instead of the teamName gate real teams
 * use): only transcripts belonging to a currently-running background spawn
 * are adopted. Completion (queue-operation on the lead) removes both kinds.
 */
export function scanForBackgroundAgentFiles(
  leadId: number,
  agents: AgentStateStore,
  nextAgentIdRef: { current: number },
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  persistAgents: () => void,
  onAgentCreated?: (agent: AgentState) => void,
): void {
  if (!teamProvider) return;
  const lead = agents.get(leadId);
  if (!lead || !lead.sessionId || !lead.projectDir) return;
  if (!agentUsesTeamProvider(lead)) return;
  const liveSpawnIds = liveSpawnToolIds(lead);
  if (liveSpawnIds.size === 0) return;

  const entries = teamProvider.discoverTeammates(lead.projectDir, lead.sessionId);
  for (const entry of entries) {
    if (!entry.toolUseId || !liveSpawnIds.has(entry.toolUseId)) continue;

    let alreadyTracked = subagentWatch?.isWatching(entry.jsonlPath) ?? false;
    if (!alreadyTracked) {
      for (const a of agents.values()) {
        if (pathsMatch(a.jsonlFile, entry.jsonlPath)) {
          alreadyTracked = true;
          break;
        }
      }
    }
    if (alreadyTracked) continue;

    // Foreground spawns (Agent run_in_background:false — the tool stays open
    // for the whole run) write the same sidecar shape. They are within-turn
    // work whatever the sidecar says: watch them, never seat them.
    const isForeground = !lead.backgroundAgentToolIds.has(entry.toolUseId);

    if (!entry.name || isForeground) {
      // Unnamed spawn = Sub-agent: keep the Subtask character, watch the
      // transcript in the shadow store for live activity. No agentCreated, no
      // subagentClear, no persistence.
      subagentWatch?.watch(lead, leadId, {
        jsonlPath: entry.jsonlPath,
        toolUseId: entry.toolUseId,
      });
      continue;
    }

    // Named spawn = Teammate.
    const id = nextAgentIdRef.current++;
    const agent: AgentState = {
      id,
      // In-process: shares the lead's session (like an inline teammate). Never
      // registered with the session router -- it would overwrite the lead.
      sessionId: lead.sessionId,
      terminalRef: undefined,
      isExternal: true,
      workingDirectory: lead.workingDirectory,
      projectDir: lead.projectDir,
      jsonlFile: entry.jsonlPath,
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
      hookDelivered: false,
      lastDataAt: Date.now(),
      linesProcessed: 0,
      seenUnknownRecordTypes: new Set(),
      contextTokens: 0,
      maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
      // Background teammates share their Lead's session/provider identity.
      providerId: lead.providerId,
      // Teammate-like linkage, but NO teamName: config polling must not touch these.
      agentName: entry.name,
      leadAgentId: leadId,
      spawnToolUseId: entry.toolUseId,
    };

    if (lead.palette !== undefined) {
      agent.palette = lead.palette;
      agent.hueShift = lead.hueShift ?? 0;
    } else {
      assignPaletteIfNeeded(agent, agents);
    }
    agents.set(id, agent);

    // Derived team: spawning a named agent makes the spawner a Lead, whether
    // or not the CLI registered a team. No teamName on purpose (see above).
    if (!lead.isTeamLead) {
      lead.isTeamLead = true;
      agents.broadcast({
        type: 'agentTeamInfo',
        id: leadId,
        teamName: lead.teamName,
        agentName: lead.agentName,
        isTeamLead: true,
        leadAgentId: lead.leadAgentId,
      });
    }

    persistAgents();

    console.log(
      `[Pixel Agents] Background teammate detected: "${agent.agentName}" (Agent ${id}) for lead Agent ${leadId} (${path.basename(entry.jsonlPath)})`,
    );

    // The transient Subtask sub-character is superseded by this real character.
    agents.broadcast({ type: 'subagentClear', id: leadId, parentToolId: entry.toolUseId });

    onAgentCreated?.(agent);

    startFileWatching(
      id,
      entry.jsonlPath,
      agents,
      fileWatchers,
      pollingTimers,
      waitingTimers,
      permissionTimers,
    );
    readNewLines(id, agents, waitingTimers, permissionTimers);
  }
}

/**
 * Scan team config files (via the active TeamProvider) to detect teammate
 * dismissals. A teammate is considered dismissed if:
 *   - The team config no longer lists them in members, OR
 *   - The team config file is missing/unreadable (team dissolved)
 *
 * This is the authoritative source of truth for Agent Teams membership.
 * Returns the IDs of teammates that should be removed.
 */
export function scanTeamConfigsForRemovals(agents: AgentStateStore): number[] {
  const toRemove: number[] = [];
  if (!teamProvider) return toRemove;
  // Group teammates by their teamName for efficient config lookups
  const teammatesByTeam = new Map<string, Array<{ id: number; agent: AgentState }>>();
  for (const [id, agent] of agents) {
    if (agent.leadAgentId === undefined || agent.teamUsesTmux || !agent.teamName) continue;
    let list = teammatesByTeam.get(agent.teamName);
    if (!list) {
      list = [];
      teammatesByTeam.set(agent.teamName, list);
    }
    list.push({ id, agent });
  }

  for (const [teamName, members] of teammatesByTeam) {
    // Provider owns both the read and parse -- returns null on any failure (team dissolved)
    const memberNames = teamProvider.getTeamMembers(teamName);

    for (const { id, agent } of members) {
      if (memberNames === null) {
        toRemove.push(id);
      } else if (agent.agentName && !memberNames.has(agent.agentName)) {
        toRemove.push(id);
      }
    }
  }

  return toRemove;
}

/**
 * Scan all tracked project dirs for teammate JSONL files.
 * Called periodically as a fallback when hooks are disabled.
 */
export function scanAllTeammateFiles(
  nextAgentIdRef: { current: number },
  agents: AgentStateStore,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,

  persistAgents: () => void,
  onAgentCreated?: (agent: AgentState) => void,
): void {
  // For each known lead agent, ask the provider to scan for teammate transcripts.
  // CRITICAL: only scan agents that JSONL has confirmed as team leads (teamName set).
  // Without this gate we'd pick up basic subagents' JSONL files (which some CLIs also
  // write to the same teammate directory) and create spurious teammate characters for
  // them when the Agent Teams feature is OFF.
  for (const [agentId, agent] of agents) {
    // Only scan for lead agents (not teammates themselves)
    if (agent.leadAgentId !== undefined) continue;
    if (!agent.sessionId || !agent.projectDir) continue;
    // Anonymous background agents (teams OFF): adopt sidecar transcripts for the
    // lead's live background spawns. Gated by toolUseId matching, not teamName;
    // no-ops instantly when the lead has no live background spawns.
    scanForBackgroundAgentFiles(
      agentId,
      agents,
      nextAgentIdRef,
      fileWatchers,
      pollingTimers,
      waitingTimers,
      permissionTimers,
      persistAgents,
      onAgentCreated,
    );
    // Gate: basic-mode agents never get teamName set. Real team leads do, via JSONL.
    if (!agent.teamName) continue;

    scanForTeammateFiles(
      agent.projectDir,
      agent.sessionId,
      agentId,
      nextAgentIdRef,
      agents,
      fileWatchers,
      pollingTimers,
      waitingTimers,
      permissionTimers,
      persistAgents,
      onAgentCreated,
    );
  }
}

// ── External session support (VS Code extension panel, etc.) ──

/**
 * Adopt an external session detected via hooks (SessionStart for unknown session_id).
 * Thinner wrapper than filesystem-based adoptExternalSession: hooks provide
 * transcript_path and cwd directly, no scanning needed.
 */
/**
 * Reconcile a hook's SessionStart with a placeholder agent from a
 * just-launched terminal, if one exists. Cursor/Codex don't support a
 * caller-chosen session id (HookProvider.usesCallerAssignedSessionId is
 * falsy for them), so launchNewTerminal seeds a temporary
 * `pending-<providerId>-*` id and creates the character immediately; the
 * CLI's own real session id only becomes known here, via the SessionStart
 * hook. Without this check, the placeholder would sit inert forever (its
 * fake id never matches another event again) while a *second* agent gets
 * created on every launch -- a visible duplicate character, and the real
 * one wouldn't have a terminalRef either.
 *
 * This is a Launch completing, not a newly-detected external session -- the
 * user already asked for this agent to exist here, so it must NOT go
 * through the candidate-confirmation flow (see agentCandidates.ts). Callers
 * check this FIRST and only propose a candidate when it returns false.
 *
 * Returns true if a placeholder was found and reconciled (caller is done);
 * false if there was none (caller should treat this as a genuine detection).
 */
export function reconcilePendingLaunchFromHook(
  sessionId: string,
  transcriptPath: string | undefined,
  cwd: string,
  knownJsonlFiles: Set<string>,
  agents: AgentStateStore,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  persistAgents: () => void,
  onAgentCreated?: (agent: AgentState) => void,
  providerId?: string,
): boolean {
  if (!providerId) return false;
  const marker = `pending-${providerId}-`;
  const placeholder = [...agents.values()]
    .filter((a) => !a.hookDelivered && a.sessionId.startsWith(marker))
    .sort((a, b) => a.id - b.id)[0];
  if (!placeholder) return false;

  placeholder.sessionId = sessionId;
  placeholder.providerId = providerId;
  placeholder.workingDirectory ??= cwd;
  placeholder.folderName =
    folderNameResolver?.({ cwd, projectDir: transcriptPath ? path.dirname(transcriptPath) : undefined }) ??
    (cwd ? path.basename(cwd) : placeholder.folderName);
  placeholder.hookDelivered = true;
  if (transcriptPath && !placeholder.jsonlFile) {
    knownJsonlFiles.add(transcriptPath);
    placeholder.jsonlFile = transcriptPath;
    placeholder.fileOffset = 0; // session just started -- nothing meaningful to skip
    placeholder.hooksOnly = undefined; // upgrade: real JSONL tailing now available
    startFileWatching(
      placeholder.id,
      transcriptPath,
      agents,
      fileWatchers,
      pollingTimers,
      waitingTimers,
      permissionTimers,
    );
    readNewLines(placeholder.id, agents, waitingTimers, permissionTimers);
  }
  // The placeholder's real identity (sessionId, providerId, folderName) just
  // resolved -- this window's edit, must win any cross-window merge.
  agents.markDirty(placeholder.id);
  persistAgents();
  if (debug) {
    console.log(
      `[Pixel Agents] Hook: Agent ${placeholder.id} - reconciled placeholder session -> ${sessionId.slice(0, 8)}...`,
    );
  }
  onAgentCreated?.(placeholder);
  return true;
}

/**
 * Perform the actual adoption of a session Pixel Agents did not launch --
 * creates a real AgentState from hook-supplied identity. Callers must check
 * reconcilePendingLaunchFromHook() first (a Launch completing is not this).
 * As of the candidate-confirmation flow (agentCandidates.ts), this is no
 * longer called automatically from a hook -- it's invoked once the user
 * accepts the corresponding candidate (see the future acceptAgentCandidate
 * client message handler), using the fields AgentCandidate carried.
 */
export function adoptExternalSessionFromHook(
  sessionId: string,
  transcriptPath: string | undefined,
  cwd: string,
  knownJsonlFiles: Set<string>,
  nextAgentIdRef: { current: number },
  agents: AgentStateStore,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,

  persistAgents: () => void,
  onAgentCreated?: (agent: AgentState) => void,
  providerId?: string,
): void {
  if (transcriptPath) {
    // File-based provider (Claude, Codex): adopt with JSONL file watching
    // Guard: don't adopt if file is already tracked by an agent
    for (const agent of agents.values()) {
      if (pathsMatch(agent.jsonlFile, transcriptPath)) return;
    }
    // Don't check knownJsonlFiles here -- hooks confirmed this is a real session,
    // and seeded files at startup are in knownJsonlFiles but may become active later.
    if (dismissalTracker!.isDismissed(transcriptPath)) return;
    if (dismissalTracker!.isPermanentlyDismissed(transcriptPath)) return;

    knownJsonlFiles.add(transcriptPath);
    const projectDir = path.dirname(transcriptPath);
    const folderName =
      folderNameResolver?.({ cwd, projectDir }) ??
      folderNameFromProjectDir(path.basename(cwd || projectDir));

    adoptExternalSession(
      transcriptPath,
      projectDir,
      nextAgentIdRef,
      agents,
      fileWatchers,
      pollingTimers,
      waitingTimers,
      permissionTimers,
      persistAgents,
      folderName,
      providerId,
      cwd,
    );

    const adoptedAgent = [...agents.values()].find((a) => pathsMatch(a.jsonlFile, transcriptPath));
    if (adoptedAgent && debug) {
      console.log(
        `[Pixel Agents] Hook: Agent ${adoptedAgent.id} - detected external session ${path.basename(transcriptPath)}${adoptedAgent.folderName ? ` (${adoptedAgent.folderName})` : ''}`,
      );
    }
    if (adoptedAgent) {
      adoptedAgent.sessionId = sessionId;
      adoptedAgent.providerId = providerId;
      adoptedAgent.hookDelivered = true;
      onAgentCreated?.(adoptedAgent);
    }
  } else {
    // Hooks-only provider (OpenCode, Copilot, or Cursor/Codex when
    // resolveTranscriptPath couldn't find the file yet): no transcript file, all
    // state from hooks.
    const id = nextAgentIdRef.current++;
    const folderName = folderNameResolver?.({ cwd }) ?? (cwd ? path.basename(cwd) : undefined);
    const agent: AgentState = {
      id,
      sessionId,
      terminalRef: undefined,
      isExternal: true,
      workingDirectory: cwd,
      projectDir: cwd,
      jsonlFile: '',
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
      hookDelivered: true,
      hooksOnly: true,
      providerId,
      lastDataAt: Date.now(),
      linesProcessed: 0,
      seenUnknownRecordTypes: new Set(),
      folderName,
      contextTokens: 0,
      maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
    };
    assignPaletteIfNeeded(agent, agents);
    agents.set(id, agent);
    persistAgents();
    if (debug) {
      console.log(
        `[Pixel Agents] Hook: Agent ${id} - detected hooks-only external session${folderName ? ` (${folderName})` : ''}`,
      );
    }
    onAgentCreated?.(agent);
  }
}

/**
 * Attach a transcript file to an agent still stuck in hooks-only mode (empty
 * `jsonlFile`) -- the retry counterpart to the immediate upgrade inside
 * `adoptExternalSessionFromHook`'s placeholder-reconciliation branch, for
 * providers whose `resolveTranscriptPath` raced the CLI's own lazy file
 * creation at SessionStart and came up empty the first time (see
 * TRANSCRIPT_PATH_RETRY_* in constants.ts). Returns true if it attached the
 * file; false if the agent is gone or already has a transcript (nothing to do,
 * caller should stop retrying either way).
 */
export function attachResolvedTranscriptPath(
  agentId: number,
  transcriptPath: string,
  agents: AgentStateStore,
  knownJsonlFiles: Set<string>,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  persistAgents: () => void,
): boolean {
  const agent = agents.get(agentId);
  if (!agent || agent.jsonlFile) return false;

  knownJsonlFiles.add(transcriptPath);
  agent.jsonlFile = transcriptPath;
  agent.fileOffset = 0; // nothing meaningful to skip -- the file was just created
  agent.hooksOnly = undefined; // upgrade: real JSONL tailing now available
  startFileWatching(agentId, transcriptPath, agents, fileWatchers, pollingTimers, waitingTimers, permissionTimers);
  readNewLines(agentId, agents, waitingTimers, permissionTimers);
  persistAgents();
  if (debug) {
    console.log(
      `[Pixel Agents] Hook: Agent ${agentId} - late-resolved transcript path -> ${path.basename(transcriptPath)}`,
    );
  }
  return true;
}

function adoptExternalSession(
  jsonlFile: string,
  projectDir: string,
  nextAgentIdRef: { current: number },
  agents: AgentStateStore,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,

  persistAgents: () => void,
  folderName?: string,
  providerId?: string,
  workingDirectory?: string,
): void {
  const id = nextAgentIdRef.current++;
  // Decide whether to replay the existing file content or skip to its end.
  //
  // The external scanner runs every EXTERNAL_SCAN_INTERVAL_MS. A freshly-created
  // session writes its first records in the gap between scanner ticks (typical
  // mock-claude scenarios: tool_use at t=1s, scanner ticks at t=3s). If we
  // unconditionally skip to the end of the file, those pre-adoption records
  // are silently discarded — the agent character appears but its tool history
  // and active tools never surface, producing a "stuck on Idle" UI and flaky
  // e2e failures whose mode depends entirely on scanner-tick alignment.
  //
  // Heuristic: a file whose birthtime is inside the scan window (2× the
  // interval, for one missed tick of margin) is "a session we just watched
  // come to life" — replay it from the start so no records are lost. Older
  // files are ongoing sessions the user already had running before adoption;
  // for those we keep the original skip-to-end behavior so an hours-long
  // session doesn't flash hundreds of past tool overlays through the UI.
  //
  // birthtimeMs is reliable on macOS APFS, Windows NTFS, and modern Linux
  // ext4. On filesystems that don't track it, Node returns the epoch (0) —
  // we treat that as "very old" and skip to end, matching prior behavior.
  let fileOffset = 0;
  try {
    const stat = fs.statSync(jsonlFile);
    const ageMs = stat.birthtimeMs > 0 ? Date.now() - stat.birthtimeMs : Number.POSITIVE_INFINITY;
    const freshnessWindowMs = EXTERNAL_SCAN_INTERVAL_MS * 2;
    fileOffset = ageMs <= freshnessWindowMs ? 0 : stat.size;
  } catch {
    /* start from beginning if stat fails */
  }
  const resolvedSessionId =
    readTranscriptSessionId(jsonlFile, providerId) ?? path.basename(jsonlFile, '.jsonl');
  const agent: AgentState = {
    id,
    sessionId: resolvedSessionId,
    terminalRef: undefined,
    isExternal: true,
    workingDirectory,
    projectDir,
    jsonlFile,
    fileOffset,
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
    hookDelivered: false,
    lastDataAt: Date.now(),
    linesProcessed: 0,
    seenUnknownRecordTypes: new Set(),
    folderName,
    contextTokens: 0,
    maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
    providerId,
  };

  assignPaletteIfNeeded(agent, agents);
  agents.set(id, agent);
  persistAgents();

  // Log is emitted by the caller (adoptExternalSessionFromHook or scanExternalDir)
  // to use the correct prefix (Hook: vs Watcher:).

  startFileWatching(
    id,
    jsonlFile,
    agents,
    fileWatchers,
    pollingTimers,
    waitingTimers,
    permissionTimers,
  );
  readNewLines(id, agents, waitingTimers, permissionTimers);
}

/**
 * Periodically scans for external sessions (VS Code extension panel, etc.)
 * that produce JSONL files without an associated terminal.
 */
export function startExternalSessionScanning(
  _projectDir: string,
  knownJsonlFiles: Set<string>,
  nextAgentIdRef: { current: number },
  agents: AgentStateStore,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
  _jsonlPollTimers: Map<number, ReturnType<typeof setInterval>>,

  persistAgents: () => void,
  watchAllSessionsRef?: { current: boolean },
  hooksEnabledRef?: { current: boolean },
): ReturnType<typeof setInterval> {
  const scan = (): void => {
    // Scan all tracked project dirs in both hooks and heuristic modes. Hooks are
    // a fast path for producers that emit hook events; polling remains the
    // discovery path for workspace JSONL sessions created without hooks.
    for (const dir of trackedProjectDirs) {
      const providerId = providerIdForTrackedProjectDir(dir);
      if (getFileWatcherHookProvider(providerId)?.sessionDirsAreWorkspaceScoped === false) {
        continue;
      }
      scanExternalDir(
        dir,
        knownJsonlFiles,
        nextAgentIdRef,
        agents,
        fileWatchers,
        pollingTimers,
        waitingTimers,
        permissionTimers,
        persistAgents,
        hooksEnabledRef,
        providerId,
      );
    }
    // If "Watch All Sessions" is ON, also scan all global project dirs
    if (watchAllSessionsRef?.current) {
      scanGlobalProjectDirs(
        knownJsonlFiles,
        nextAgentIdRef,
        agents,
        fileWatchers,
        pollingTimers,
        waitingTimers,
        permissionTimers,
        persistAgents,
      );
    }
  };

  // Populate the office immediately after a reload; waiting for the first
  // three-second interval left Watch All Sessions visibly empty on startup.
  scan();
  return setInterval(scan, EXTERNAL_SCAN_INTERVAL_MS);
}

/** Scan a single project dir for external sessions. */
export function scanExternalDir(
  projectDir: string,
  knownJsonlFiles: Set<string>,
  // Unused since the candidate-confirmation flow replaced this scanner's direct
  // adoptExternalSession() call with agentCandidates.propose() -- kept
  // (underscore-prefixed) rather than removed because the future
  // acceptAgentCandidate wiring will need them again to perform the real
  // adoption once a candidate found here is accepted.
  _nextAgentIdRef: { current: number },
  agents: AgentStateStore,
  _fileWatchers: Map<number, fs.FSWatcher>,
  _pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  _waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  _permissionTimers: Map<number, ReturnType<typeof setTimeout>>,

  _persistAgents: () => void,
  /** True when hooks are delivering. Only then does the hook-driven fast-attach
   *  own teammate sessions; with hooks off this scan IS their discovery path. */
  hooksEnabledRef?: { current: boolean },
  /** Provider that owns this directory's transcript format. */
  providerId?: string,
): void {
  const files = listWorkspaceTranscripts(projectDir, providerId);
  if (files.length === 0) return;

  const now = Date.now();

  // If an internal agent in this projectDir is still waiting for its JSONL file
  // (file doesn't exist), skip all adoptions. The agent may have done /resume,
  // and agentManager will detect and reassign it. Prevents the scanner from
  // stealing the file as a new external agent.
  const hasOrphanedInternal = [...agents.values()].some((a) => {
    if (a.isExternal || !pathsMatch(a.projectDir, projectDir)) return false;
    try {
      fs.statSync(a.jsonlFile);
      return false;
    } catch {
      return true;
    }
  });
  if (hasOrphanedInternal) return;

  // SessionEnd(clear/resume) marks the current agent pending before SessionStart
  // reassigns it. Do not let the external scanner steal the replacement file in
  // that brief window.
  const hasPendingReassignment = [...agents.values()].some(
    (agent) => agent.pendingClear && pathsMatch(agent.projectDir, projectDir),
  );
  if (hasPendingReassignment) return;

  for (const file of files) {
    // --resume detection: seeded files whose mtime changed have new data.
    // Adopt directly, bypassing content check (old /clear files have
    // /clear content but should still be adoptable when resumed).
    // File stays in knownJsonlFiles (safe from per-agent /clear stealing).
    const seededMtime = dismissalTracker!.getSeededMtime(file);
    if (seededMtime !== undefined) {
      // Seeded files are pre-existing at extension startup. If mtime changed,
      // it could be --resume or internal agent activity. Don't adopt or reassign
      // here (too ambiguous, causes cascading stealing). Just remove from tracking
      // so the file can be handled through normal adoption if appropriate.
      try {
        const stat = fs.statSync(file);
        if (stat.mtimeMs > seededMtime) {
          dismissalTracker!.clearSeededMtime(file);
          knownJsonlFiles.delete(file);
        }
      } catch {
        /* ignore */
      }
      continue;
    }

    // Skip files already known (seeded or adopted).
    if (knownJsonlFiles.has(file)) continue;

    // Skip files permanently dismissed by /clear (never re-adopted)
    if (dismissalTracker!.isPermanentlyDismissed(file)) continue;

    // Skip files recently dismissed by the user (closed via X).
    // isDismissed() handles the 3-minute cooldown and auto-expires old entries.
    if (dismissalTracker!.isDismissed(file)) continue;

    // Check if already tracked by an agent (normalize paths for comparison).
    // This prevents the external scanner from adopting /clear files (already
    // reassigned to a terminal agent) while allowing untracked files through.
    let tracked = false;
    for (const agent of agents.values()) {
      if (pathsMatch(agent.jsonlFile, file)) {
        tracked = true;
        break;
      }
    }
    if (tracked) continue;

    // WITH HOOKS ON, teammate sessions belong to team discovery, not to generic
    // external adoption. Newer harnesses run each spawned agent as its own
    // top-level session inside the LEAD's projectDir, so this scan sees it too
    // -- and since workspace polling now runs under hooks as well, it can win
    // the race against the hook-driven fast-attach. Adopting it here would strip
    // the teammate identity (no leadAgentId, generic seat instead of the seat
    // closest to its lead).
    //
    // WITH HOOKS OFF there is no fast-attach, so this scan is the ONLY discovery
    // path for tmux teammates and must keep adopting them (they self-identify
    // from their record tags afterwards). Hence the hooksEnabledRef gate.
    //
    // Skip only when the lead is actually tracked; an orphan team session still
    // falls through to normal adoption.
    const teamMeta = hooksEnabledRef?.current
      ? teamProvider?.getTeamMetadataForSession(file)
      : null;
    if (teamMeta?.teamName && teamMeta.agentName) {
      let leadTracked = false;
      for (const agent of agents.values()) {
        if (agent.teamName === teamMeta.teamName && agent.leadAgentId === undefined) {
          leadTracked = true;
          break;
        }
      }
      if (leadTracked) continue;
    }

    // Only adopt recently-active files (modified within threshold).
    try {
      const stat = fs.statSync(file);
      if (now - stat.mtimeMs > EXTERNAL_ACTIVE_THRESHOLD_MS) continue;
    } catch {
      continue;
    }

    // Content check with two-tick delay for /clear files:
    // First tick: skip /clear files (give per-agent 3s to claim for internal /clear).
    // Second tick: per-agent didn't claim → adopt as new external agent.
    try {
      const buf = Buffer.alloc(8192);
      const fd = fs.openSync(file, 'r');
      const bytesRead = fs.readSync(fd, buf, 0, 8192, 0);
      fs.closeSync(fd);
      if (buf.toString('utf-8', 0, bytesRead).includes('/clear</command-name>')) {
        if (!dismissalTracker!.hasPendingClear(file)) {
          dismissalTracker!.registerPendingClear(file);
          continue; // First tick: skip, give per-agent a chance
        }
        dismissalTracker!.clearPendingClear(file);
        // Second tick: per-agent didn't claim → fall through to adopt
      }
    } catch {
      continue;
    }

    knownJsonlFiles.add(file);
    console.log(`[Pixel Agents] Watcher: candidate session detected ${path.basename(file)}`);
    // Was a direct adoptExternalSession() call before the candidate-confirmation
    // flow -- now only proposed, and only created for real once the user
    // accepts it (see agentCandidates.ts and the acceptAgentCandidate client
    // message handler). nextAgentIdRef/persistAgents are unused here as a
    // result -- kept as parameters so this signature still matches its caller
    // and accept()'s use of the same underlying adoption function.
    const folderName =
      folderNameResolver?.({ cwd: projectDir, projectDir }) ?? folderNameFromProjectDir(path.basename(projectDir));
    const candidate = agentCandidates.propose({
      providerId,
      sessionId: readTranscriptSessionId(file, providerId) ?? path.basename(file, '.jsonl'),
      transcriptPath: file,
      cwd: projectDir,
      folderName,
    });
    if (candidate) agents.broadcast({ type: 'agentCandidateDetected', ...agentCandidates.toSummary(candidate) });
  }
}

/** Derive a readable folder name from the Claude project dir hash. */
function folderNameFromProjectDir(dirName: string): string {
  const parts = dirName.replace(/^-+/, '').split('-');
  return parts[parts.length - 1] || dirName;
}

/** Legacy one-level global scan for third-party providers that have not yet
 * supplied their own session enumerator. */
function legacyGlobalSessions(
  provider: HookProvider,
): Array<{ transcriptPath: string; projectDir: string }> {
  const sessions: Array<{ transcriptPath: string; projectDir: string }> = [];
  for (const root of provider.getAllSessionRoots?.() ?? []) {
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const projectDir = path.join(root, entry.name);
        for (const file of fs.readdirSync(projectDir)) {
          if (file.endsWith('.jsonl'))
            sessions.push({ transcriptPath: path.join(projectDir, file), projectDir });
        }
      }
    } catch {
      // Root missing or changing while a CLI starts: retry next scan.
    }
  }
  return sessions;
}

/** Scan every bundled provider for active sessions (global discovery — powers
 *  the "Watch All Sessions" toggle). Each provider owns its storage traversal,
 *  so nested Cursor and date-partitioned Codex transcripts are discoverable. */
export function scanGlobalProjectDirs(
  knownJsonlFiles: Set<string>,
  // Unused since the candidate-confirmation flow replaced this scanner's direct
  // adoptExternalSession() call with agentCandidates.propose() -- kept
  // (underscore-prefixed) rather than removed because the future
  // acceptAgentCandidate wiring will need them again to perform the real
  // adoption once a candidate found here is accepted.
  _nextAgentIdRef: { current: number },
  agents: AgentStateStore,
  _fileWatchers: Map<number, fs.FSWatcher>,
  _pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  _waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  _permissionTimers: Map<number, ReturnType<typeof setTimeout>>,

  _persistAgents: () => void,
): void {
  const now = Date.now();
  for (const provider of hookProviders.values()) {
    // Mirror scanExternalDir's hasOrphanedInternal guard: a terminal just launched
    // for a provider without a caller-chosen session id (Cursor/Codex) is seeded
    // with a `pending-<providerId>-*` placeholder (see agentManager.launchNewTerminal)
    // until its SessionStart hook resolves the real session id and reconciles it
    // (fileWatcher.adoptExternalSessionFromHook). That reconciliation is normally
    // fast, but for providers whose sessions live outside any tracked workspace dir
    // (sessionDirsAreWorkspaceScoped: false -- currently only Codex), this scanner
    // sees the real transcript directly and has no equivalent placeholder-awareness.
    // Once the first turn's response pushes the file past the activity-filter size,
    // a scan tick that lands before the confirming hook event (Stop/Notification/
    // PermissionRequest) would adopt it as a second, unnamed agent and steal the
    // session out from under the terminal the user already has open. Skip this
    // provider's adoption entirely while such a placeholder is still pending --
    // the reconciliation path owns it once the hook catches up.
    const pendingMarker = `pending-${provider.id}-`;
    const hasPendingPlaceholder = [...agents.values()].some(
      (a) => !a.hookDelivered && a.sessionId.startsWith(pendingMarker),
    );
    if (hasPendingPlaceholder) continue;
    const sessions = provider.getGlobalSessions?.() ?? legacyGlobalSessions(provider);
    for (const { transcriptPath: file, projectDir } of sessions) {
      // Skip directories already tracked by workspace scanning
      if (provider.sessionDirsAreWorkspaceScoped !== false && isTrackedProjectDir(projectDir)) {
        continue;
      }
      if (knownJsonlFiles.has(file)) continue;
      let tracked = false;
      for (const agent of agents.values()) {
        if (pathsMatch(agent.jsonlFile, file)) {
          tracked = true;
          break;
        }
      }
      if (tracked) continue;
      // Activity filter: >3KB AND modified within 10 minutes
      try {
        const stat = fs.statSync(file);
        if (stat.size < GLOBAL_SCAN_ACTIVE_MIN_SIZE) continue;
        if (now - stat.mtimeMs > GLOBAL_SCAN_ACTIVE_MAX_AGE_MS) continue;
      } catch {
        continue;
      }
      // Some providers write transcripts that pass the activity filter but aren't
      // live sessions (e.g. Codex Desktop's bulk history import) -- skip those so
      // we don't spawn agent characters for sessions nobody is actually running.
      if (provider.isAdoptableGlobalSession?.(file) === false) {
        knownJsonlFiles.add(file);
        continue;
      }

      const workingDirectory = readTranscriptWorkingDirectory(file);
      const folderName =
        folderNameResolver?.({ cwd: workingDirectory, projectDir }) ??
        folderNameFromProjectDir(path.basename(workingDirectory ?? projectDir));
      knownJsonlFiles.add(file);
      console.log(
        `[Pixel Agents] Watcher: candidate global session detected ${path.basename(file)} (${folderName})`,
      );
      // Was a direct adoptExternalSession() call before the candidate-confirmation
      // flow -- now only proposed, and only created for real once the user
      // accepts it (see agentCandidates.ts). nextAgentIdRef/persistAgents are
      // unused here as a result -- kept as parameters so this signature still
      // matches its caller and accept()'s use of the same underlying adoption
      // function.
      const candidate = agentCandidates.propose({
        providerId: provider.id,
        sessionId: readTranscriptSessionId(file, provider.id) ?? path.basename(file, '.jsonl'),
        transcriptPath: file,
        cwd: workingDirectory,
        folderName,
      });
      if (candidate) agents.broadcast({ type: 'agentCandidateDetected', ...agentCandidates.toSummary(candidate) });
    }
  }
}

/**
 * Periodically removes stale external agents whose JSONL files
 * haven't been modified recently.
 */
export function startStaleExternalAgentCheck(
  agents: AgentStateStore,
  hooksEnabledRef?: { current: boolean },
): ReturnType<typeof setInterval> {
  return setInterval(() => {
    // When hooks are active, SessionEnd handles agent cleanup.
    if (hooksEnabledRef?.current) return;
    const toRemove: number[] = [];

    for (const [id, agent] of agents) {
      if (!agent.isExternal || agent.archived) continue;

      // Only act if the JSONL file has been deleted from disk.
      // Inactive external agents stay alive so they can resume when
      // the session continues (e.g., claude --resume).
      try {
        fs.statSync(agent.jsonlFile);
        // File still exists — keep the agent alive regardless of mtime
      } catch {
        // File deleted -- not a user decision, so only detach: the
        // character keeps its identity, just loses its live connection.
        toRemove.push(id);
      }
    }

    for (const id of toRemove) {
      // Deliberately NOT touching knownJsonlFiles here: the agent stays in
      // the store pointing at this same jsonlFile (see AgentRuntime.detachAgent),
      // so if the file reappears it must still resolve to this same character
      // instead of being re-adopted as a brand-new one.
      console.log(`[Pixel Agents] Watcher: Agent ${id} - transcript gone, detaching (identity kept)`);
      agentDetachCallback?.(id);
    }
  }, EXTERNAL_STALE_CHECK_INTERVAL_MS);
}

export function reassignAgentToFile(
  agentId: number,
  newFilePath: string,
  agents: AgentStateStore,
  fileWatchers: Map<number, fs.FSWatcher>,
  pollingTimers: Map<number, ReturnType<typeof setInterval>>,
  waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
  permissionTimers: Map<number, ReturnType<typeof setTimeout>>,

  persistAgents: () => void,
): void {
  const agent = agents.get(agentId);
  if (!agent) return;

  // Stop old file watching
  fileWatchers.get(agentId)?.close();
  fileWatchers.delete(agentId);
  const pt = pollingTimers.get(agentId);
  if (pt) {
    clearInterval(pt);
  }
  pollingTimers.delete(agentId);

  // Clear activity
  cancelWaitingTimer(agentId, waitingTimers);
  cancelPermissionTimer(agentId, permissionTimers);
  clearAgentActivity(agent, agentId, agents, permissionTimers);

  // Permanently dismiss old file so scanners never re-adopt it as external
  dismissalTracker!.permanentlyDismiss(agent.jsonlFile);

  // Swap to new file (update sessionId for hook registration).
  // Keep hookDelivered — if hooks worked before /clear, they'll work after.
  agent.sessionId =
    readTranscriptSessionId(newFilePath, agent.providerId) ?? path.basename(newFilePath, '.jsonl');
  agent.jsonlFile = newFilePath;
  agent.fileOffset = 0;
  agent.lineBuffer = '';
  persistAgents();

  // Start watching new file
  startFileWatching(
    agentId,
    newFilePath,
    agents,
    fileWatchers,
    pollingTimers,
    waitingTimers,
    permissionTimers,
  );
  readNewLines(agentId, agents, waitingTimers, permissionTimers);
}
