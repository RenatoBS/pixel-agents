/**
 * Provider abstraction for AI agent tools.
 *
 * Only HookProvider ships today (Claude Code). Transcript-polling and push-based
 * provider types will be added when a real second provider (Codex, Goose,
 * Discord, etc.) actually lands, derived from that provider's needs rather than
 * speculation.
 */

import type { TeamProvider } from './teamProvider.js';

// ── Normalized Events (all provider types produce these) ──────

export type AgentEvent =
  | {
      kind: 'toolStart';
      toolId: string;
      toolName: string;
      input?: unknown;
      /** True when the tool was spawned to run in the background (e.g. Claude's
       *  `run_in_background` on Agent/Task). Handlers use this to suppress ghost
       *  sub-agent characters for teammate spawns. */
      runInBackground?: boolean;
    }
  | { kind: 'toolEnd'; toolId: string }
  | {
      kind: 'turnEnd';
      /** True when the turn ended because the agent went idle waiting on the
       *  user (Claude's Notification(idle_prompt)) rather than simply finishing
       *  its response (Stop). Drives the "Waiting for input" vs "Done" label.
       *  Absent/false = the agent finished its turn (Done). */
      awaitingInput?: boolean;
    }
  | {
      kind: 'subagentStart';
      parentToolId: string;
      toolId: string;
      toolName: string;
      input?: unknown;
      runInBackground?: boolean;
    }
  | { kind: 'subagentEnd'; parentToolId: string; toolId: string }
  | {
      kind: 'subagentTurnEnd';
      parentToolId: string;
      /** 'idle' = subagent is idle and ready for more work; 'completed' = subagent
       *  reported its task done. Some providers emit only one; both route to the
       *  same handler but with different downstream cleanup. */
      reason: 'idle' | 'completed';
    }
  | { kind: 'progress'; toolId: string; data: unknown }
  | { kind: 'permissionRequest' }
  | {
      kind: 'sessionStart';
      source?: string;
      /** For external-session adoption: path to the session's transcript file
       *  (if the provider uses one). Undefined for providers without transcripts. */
      transcriptPath?: string;
      /** Working directory the session was started in. Used to match pending
       *  external sessions against known workspace folders. */
      cwd?: string;
    }
  | { kind: 'sessionEnd'; reason?: string };

// ── Hook-based Provider (CLIs with hooks APIs) ────────────────

export interface HookProvider {
  readonly kind: 'hook';
  readonly id: string;
  readonly displayName: string;
  /** Protocol version. Server refuses to dispatch events from a provider whose
   *  version it doesn't understand. Bump on every breaking change to AgentEvent
   *  / TeamProvider / HookProvider. Start at 1. */
  readonly protocolVersion: number;

  /** Normalize a raw hook event payload into an AgentEvent.
   *  Each CLI sends different JSON (Claude: snake_case, Copilot: camelCase, etc.)
   *  The provider translates to the common AgentEvent format.
   *  Return null for events we should ignore. */
  normalizeHookEvent(raw: Record<string, unknown>): {
    sessionId: string;
    event: AgentEvent;
  } | null;

  /** Install hook scripts that POST to our server. */
  installHooks(serverUrl: string, authToken: string): Promise<void>;
  /** Remove installed hook scripts. */
  uninstallHooks(): Promise<void>;
  /** Check if hooks are currently installed. */
  areHooksInstalled(): Promise<boolean>;

  /** Format tool status for display (e.g., "Read" -> "Reading foo.ts") */
  formatToolStatus(toolName: string, input?: unknown): string;
  /** Tools that don't trigger permission timers */
  readonly permissionExemptTools: ReadonlySet<string>;
  /** Tools that spawn sub-agent characters */
  readonly subagentToolNames: ReadonlySet<string>;
  /** Tools that should show the "reading" character animation instead of "typing".
   *  The provider classifies tools as read-like or write-like; the webview renders
   *  the animation. Allows new providers to override without webview edits. */
  readonly readingTools: ReadonlySet<string>;
  /** Terminal name prefix used when launching this CLI. Used by the extension to
   *  match VS Code terminals to agents for heuristic adoption. */
  readonly terminalNamePrefix?: string;
  /** True when this CLI accepts a caller-chosen session id (Claude: `--session-id
   *  <uuid>`), letting the launcher predict the transcript filename and poll for
   *  it. False/undefined means the CLI generates its own id (Cursor, Codex) --
   *  the launcher instead seeds a `pending-<providerId>-*` placeholder session id
   *  and waits for the real one to arrive via the SessionStart hook. */
  readonly usesCallerAssignedSessionId?: boolean;

  /** Context window, in tokens, for a model id this CLI reports in its
   *  transcripts. Transcripts state token usage but never the limit it counts
   *  against, so only the provider can say — and getting it wrong is visible:
   *  the office renders usage/window as a context gauge over every character.
   *  Return undefined for an unrecognized model; the runtime then keeps its
   *  previous estimate and widens it if a context ever exceeds it. */
  contextWindowForModel?(model: string | undefined): number | undefined;

  // ── Optional file fallback (heuristic mode) ──

  /** Session directories to scan. Undefined = no file fallback. */
  getSessionDirs?(workspacePath: string): string[];
  /** Whether getSessionDirs() returns a directory exclusive to one workspace.
   *  Codex partitions by date instead, so its directories must be handled by
   *  Watch All Sessions rather than normal workspace-file scanning. */
  readonly sessionDirsAreWorkspaceScoped?: boolean;
  /** Root directories containing every session this provider may have started
   *  (across all workspaces). Used by global session discovery / "Watch All
   *  Sessions". Each returned dir contains subdirs whose entries are session
   *  transcript files. Undefined = this provider doesn't support global scan. */
  getAllSessionRoots?(): string[];
  /** Enumerate global transcripts for Watch All Sessions. Providers with a
   *  nested or date-partitioned layout use this instead of exposing storage
   *  assumptions to the shared runtime. */
  getGlobalSessions?(): Array<{ transcriptPath: string; projectDir: string }>;
  /** Enumerate transcripts inside one workspace session directory returned by
   *  getSessionDirs(). The workspace scanners (scanExternalDir, ensureProjectScan
   *  seeding, scanForNewJsonlFiles) default to `*.jsonl` in that directory's
   *  first level — Claude's layout. Providers that nest files (Cursor:
   *  `<dir>/<uuid>/<uuid>.jsonl`) implement this so those sessions still show
   *  up in Discovered Sessions. Undefined = use the flat `*.jsonl` listing. */
  listWorkspaceSessions?(sessionDir: string): string[];
  /** Whether a transcript found by Watch All Sessions represents a real, live
   *  session worth adopting as an agent character. Some CLIs write transcript
   *  files that aren't live sessions at all -- e.g. Codex Desktop bulk-imports
   *  past conversations from other machines/devices into freshly-dated rollout
   *  files with no process behind them, which would otherwise pass the generic
   *  size/recency activity filter and spawn agents nobody is running. Undefined
   *  = always adoptable (the default for every provider that doesn't need this). */
  isAdoptableGlobalSession?(transcriptPath: string): boolean;
  /** Glob pattern for session files (e.g., '*.jsonl'). */
  readonly sessionFilePattern?: string;
  /** Parse one line of a transcript file into an AgentEvent. */
  parseTranscriptLine?(line: string): AgentEvent | null;
  /** Resolve a known session id (from a SessionStart hook) to its transcript file
   *  path, for providers whose SessionStart payload doesn't carry transcript_path
   *  directly and whose session directories aren't keyed by workspace (e.g.
   *  Codex's date-partitioned rollout files). Called by the runtime's generic
   *  external-session-detected handler when the hook event itself didn't supply
   *  a transcriptPath. Undefined = no such resolution is possible/needed. */
  resolveTranscriptPath?(sessionId: string, cwd: string): string | undefined;
  /** Build CLI launch command for +Agent button. */
  buildLaunchCommand?(
    sessionId: string,
    cwd: string,
    opts?: { bypassPermissions?: boolean },
  ): {
    command: string;
    args: string[];
    env?: Record<string, string>;
  };
  /** Build the command that opens an existing session in an integrated terminal.
   *  Needed by CLIs such as Codex, which generate their own session IDs and
   *  therefore cannot reliably be reattached by terminal name alone. */
  buildResumeCommand?(
    sessionId: string,
    cwd: string,
  ): {
    command: string;
    args: string[];
    env?: Record<string, string>;
  };

  // ── Optional team/subagent extension (Agent Teams on Claude; empty for single-agent CLIs) ──

  /** Optional reference to a TeamProvider. When set, the hook handler registers team-aware
   *  branches (subagent routing, teammate discovery, permission forwarding, etc.). */
  readonly team?: TeamProvider;
}

// TODO(provider type taxonomy): FileProvider (polling-only CLIs) and StreamProvider
// (push-based external services) will be added alongside the first real second provider
