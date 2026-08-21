import type * as vscode from 'vscode';

export interface AgentState {
  id: number;
  sessionId: string;
  /** Terminal reference — undefined for extension panel sessions */
  terminalRef?: vscode.Terminal;
  /** Whether this agent was detected from an external source (VS Code extension panel, etc.) */
  isExternal: boolean;
  /** Actual directory where the agent operates. Distinct from projectDir,
   *  which is the provider-owned transcript storage directory. */
  workingDirectory?: string;
  projectDir: string;
  jsonlFile: string;
  fileOffset: number;
  lineBuffer: string;
  activeToolIds: Set<string>;
  activeToolStatuses: Map<string, string>;
  activeToolNames: Map<string, string>;
  activeSubagentToolIds: Map<string, Set<string>>; // parentToolId → active sub-tool IDs
  activeSubagentToolNames: Map<string, Map<string, string>>; // parentToolId → (subToolId → toolName)
  backgroundAgentToolIds: Set<string>; // tool IDs for run_in_background Agent calls (stay alive until queue-operation)
  isWaiting: boolean;
  permissionSent: boolean;
  hadToolsInTurn: boolean;
  /** Workspace folder name (only set for multi-root workspaces) */
  folderName?: string;
  /** Timestamp of last JSONL data received (ms since epoch) */
  lastDataAt: number;
  /** Total JSONL lines processed for this agent */
  linesProcessed: number;
  /** Set of record.type values we've already warned about (prevents log spam) */
  seenUnknownRecordTypes: Set<string>;
  /** Whether a hook event has been delivered for this agent (suppresses heuristic timers) */
  hookDelivered: boolean;
  /** True when agent has no transcript file (provider doesn't use JSONL). All state from hooks. */
  hooksOnly?: boolean;
  /** Provider that created this agent (defaults to 'claude') */
  providerId?: string;
  /** A restored terminal needs its provider's resume command before it can be
   *  trusted to represent this agent's session. Transient: never persisted. */
  needsTerminalResume?: boolean;
  /** User-assigned display name shown above the character. Distinct from
   *  agentName, which is the teammate role name. */
  label?: string;
  /** Set when SessionEnd(reason=clear) fires; cleared when SessionStart(source=clear) reassigns */
  pendingClear?: boolean;
  /** Hook-generated tool ID for PreToolUse/PostToolUse correlation */
  currentHookToolId?: string;
  /** Tool name from the most recent PreToolUse, used to correlate a later SubagentStart
   *  event with the parent tool that launched it. */
  currentHookToolName?: string;
  /** True if the CURRENT PreToolUse tool call is a teammate spawn (per the provider's
   *  `team.isTeammateSpawnCall`). Authoritative source for teammate vs basic-subagent
   *  routing in SubagentStart. Set in PreToolUse, NOT cleared in PostToolUse (survives
   *  the PostToolUse-before-SubagentStart race); overwritten on the next PreToolUse. */
  currentHookIsTeammateSpawn?: boolean;

  // -- Context window usage (server/src/contextUsage.ts) --
  /** Tokens in the agent's context as of its newest turn; 0 until one is seen.
   *  A snapshot, not a running total -- it falls on compaction and /clear. */
  contextTokens: number;
  /** Observational estimate of the window `contextTokens` fits in. Widens as
   *  larger contexts appear, never shrinks. */
  maxContextTokens: number;
  /** True once this transcript produced a main-chain turn, after which
   *  sidechain records belong to sub-agents and stop moving the gauge. */
  sawMainChainUsage?: boolean;
  /** Model id that wrote the newest usage record (e.g. "claude-sonnet-5").
   *  Undefined until a transcript record names one; never cleared once set. */
  model?: string;

  // -- Agent Teams --
  teamName?: string;
  agentName?: string;
  /** True when teamName was read from the session's own record tags (tmux/
   *  inline teams, teammate sessions). Tag identity is authoritative: spawn-
   *  result re-latching (implicit-team generations on resume) only applies to
   *  tag-less leads. Transient — not persisted. */
  teamNameFromTags?: boolean;
  isTeamLead?: boolean;
  leadAgentId?: number;
  /** True when lead spawns teammates via tmux (run_in_background Agent calls) */
  teamUsesTmux?: boolean;
  /** For a promoted anonymous background agent (teams OFF): the lead's Agent
   *  tool_use id that spawned it. Links this character to the lead's
   *  backgroundAgentToolIds entry so the queue-operation completion removes it. */
  spawnToolUseId?: string;
  /** Tool ids of spawn calls whose input carried a `name` — teammates-to-be.
   *  Every agentToolStart (re-)broadcast for these carries isTeammateSpawn so
   *  the webview never creates a Subtask ghost for them. Transient, lazily
   *  created, never persisted. */
  teammateSpawnToolIds?: Set<string>;

  // -- Avatar customization --
  /** Preferred character palette (0-5). If undefined, auto-assigned for diversity. */
  palette?: number;
  /** Hue shift in degrees (0-360). Rotates the base palette colors. */
  hueShift?: number;

  // -- Archiving --
  /** True when the user archived this agent from Pixel Agents. An archived
   *  agent stays in the AgentStateStore Map (so knownJsonlFiles/dedup keep
   *  working for free) but is excluded from the office view -- restore skips
   *  it, and it only surfaces again via requestArchivedAgents/unarchiveAgent.
   *  Only ever set on top-level agents; teammates/sub-agents are never
   *  archived, only dismissed. */
  archived?: boolean;
  /** Timestamp (ms since epoch) this agent was archived. Undefined unless
   *  archived is true. */
  archivedAt?: number;

  // -- Cross-window sync (server/src/agentStatePersistence.ts) --
  /** Logical clock: advances only when AgentStateStore.markDirty(id) is
   *  called ahead of the next persist(), never merely because persist() ran.
   *  See PersistedAgent.updatedAt (core/src/schemas.ts) -- same field,
   *  mirrored here so in-memory AgentState carries it without a round-trip
   *  through disk. */
  updatedAt?: number;
}

// PersistedAgent used to be redeclared here, structurally identical to
// core/src/schemas.ts's copy but not imported from it -- a duplication that
// made it easy for the two to drift silently. Consolidated: this re-export
// is the only PersistedAgent server code should ever import.
export type { PersistedAgent } from '../../core/src/schemas.js';
