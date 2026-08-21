import type { AgentStateStore } from './agentStateStore.js';
import type { AgentState } from './types.js';

/**
 * Pure helpers for working with Lead + Teammates relationships.
 *
 * These replace the duplicated filter pattern
 *   `a.leadAgentId === agentId && !a.teamUsesTmux`
 *
 * "Inline teammate": a teammate running in-process with the lead (no separate
 * terminal). These share the lead's `session_id` in hook events, so routing
 * logic needs to redirect those events from the lead to the teammate.
 *
 * "Tmux teammate": a teammate running in a separate tmux pane with its own
 * `session_id`. Hooks route to it directly; no redirection needed.
 */

/** Is this a top-level agent (Launch created it directly), as opposed to a
 *  teammate or sub-agent spawned by one? Replaces the duplicated inline
 *  check `agent.leadAgentId === undefined && !agent.agentName` (a teammate
 *  always has both set; a plain sub-agent only lives in the shadow store and
 *  is never checked here). Not team-specific like the helpers below, but
 *  colocated with them since it exists for the same reason: one definition
 *  instead of copies that can silently drift apart. */
export function isMainAgent(agent: AgentState): boolean {
  return agent.leadAgentId === undefined && !agent.agentName;
}

/** Is this agent an inline teammate (non-tmux) of the given lead? */
export function isInlineTeammateOf(agent: AgentState, leadId: number): boolean {
  return agent.leadAgentId === leadId && !agent.teamUsesTmux;
}

/** All inline teammates of a lead. Returns [id, agent] pairs for convenience. */
export function getInlineTeammates(
  leadId: number,
  agents: AgentStateStore,
): Array<[number, AgentState]> {
  const out: Array<[number, AgentState]> = [];
  for (const [id, a] of agents) {
    if (isInlineTeammateOf(a, leadId)) out.push([id, a]);
  }
  return out;
}

/** Does this lead have any active inline teammates? */
export function hasInlineTeammates(leadId: number, agents: AgentStateStore): boolean {
  for (const a of agents.values()) {
    if (isInlineTeammateOf(a, leadId)) return true;
  }
  return false;
}

/** Does this lead have a background-teammate character (named spawn) for the
 *  given spawn tool id? Used by the turn-end re-send paths: a background tool
 *  whose spawn became its own character must NOT be re-broadcast, or the
 *  webview would recreate the Subtask sub-character alongside the real one.
 *  Unnamed (watched) spawns live in the shadow store and never match here —
 *  their re-send fires by design, keeping the Subtask alive. */
export function hasPromotedBackgroundAgent(
  leadId: number,
  toolUseId: string,
  agents: AgentStateStore,
): boolean {
  for (const a of agents.values()) {
    if (a.leadAgentId === leadId && a.spawnToolUseId === toolUseId) return true;
  }
  return false;
}
