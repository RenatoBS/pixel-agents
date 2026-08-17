import {
  CONTEXT_CRITICAL_THRESHOLD,
  CONTEXT_DANGER_THRESHOLD,
  CONTEXT_GAUGE_COLOR_CRITICAL,
  CONTEXT_GAUGE_COLOR_DANGER,
  CONTEXT_GAUGE_COLOR_OK,
  CONTEXT_GAUGE_COLOR_WARN,
  CONTEXT_WARN_THRESHOLD,
  ZOOM_DEFAULT_DPR_FACTOR,
  ZOOM_MIN,
} from '../constants.js';
import type { SubagentCharacter } from '../hooks/useExtensionMessages.js';
import type { Character, ToolActivity } from './types.js';

/** Map status prefixes back to tool names for animation selection */
const STATUS_TO_TOOL: Record<string, string> = {
  Reading: 'Read',
  Searching: 'Grep',
  Globbing: 'Glob',
  Fetching: 'WebFetch',
  'Searching web': 'WebSearch',
  Writing: 'Write',
  Editing: 'Edit',
  Running: 'Bash',
  Task: 'Task',
};

export function extractToolName(status: string): string | null {
  for (const [prefix, tool] of Object.entries(STATUS_TO_TOOL)) {
    if (status.startsWith(prefix)) return tool;
  }
  const first = status.split(/[\s:]/)[0];
  return first || null;
}

/** Compute a default integer zoom level (device pixels per sprite pixel) */
export function defaultZoom(): number {
  const dpr = window.devicePixelRatio || 1;
  return Math.max(ZOOM_MIN, Math.round(ZOOM_DEFAULT_DPR_FACTOR * dpr));
}

/** Context-gauge fill color for a given used/max ratio. Shared between the
 *  in-office overlay (ToolOverlay) and the Usage modal's aggregate view. */
export function getFuelColor(ratio: number): string {
  if (ratio >= CONTEXT_CRITICAL_THRESHOLD) return CONTEXT_GAUGE_COLOR_CRITICAL;
  if (ratio >= CONTEXT_DANGER_THRESHOLD) return CONTEXT_GAUGE_COLOR_DANGER;
  if (ratio >= CONTEXT_WARN_THRESHOLD) return CONTEXT_GAUGE_COLOR_WARN;
  return CONTEXT_GAUGE_COLOR_OK;
}

// ── Provider capabilities (tool taxonomy for rendering decisions) ────────────
// Populated once by the `providerCapabilities` postMessage after `webviewReady`.
// Modules classifying tools (character animation, subagent creation gate) read
// from here instead of hardcoding Claude-specific tool names.

const providerCaps: {
  readingTools: Set<string>;
  subagentToolNames: Set<string>;
} = {
  readingTools: new Set(),
  subagentToolNames: new Set(),
};

export function setProviderCapabilities(caps: {
  readingTools: string[];
  subagentToolNames: string[];
}): void {
  providerCaps.readingTools = new Set(caps.readingTools);
  providerCaps.subagentToolNames = new Set(caps.subagentToolNames);
}

export function isReadingToolName(name: string | null | undefined): boolean {
  return typeof name === 'string' && providerCaps.readingTools.has(name);
}

export function isSubagentToolName(name: string | null | undefined): boolean {
  return typeof name === 'string' && providerCaps.subagentToolNames.has(name);
}

// ── Activity text (shared by ToolOverlay and AgentHoverTooltip) ─────────────

// Both turn-end states show the green checkmark bubble. A finished turn (Stop)
// shows ONLY the checkmark (the label falls through to its normal idle text);
// going idle waiting on the user (Notification(idle_prompt)) additionally
// surfaces this label. Driven by Character.waitingAwaitingInput.
export const WAITING_INPUT_ACTIVITY_TEXT = 'Waiting for input';

/** Derive a short human-readable activity string from tools/status for a
 *  non-sub-agent character. */
function getAgentActivityText(
  agentId: number,
  agentTools: Record<number, ToolActivity[]>,
  isActive: boolean,
  bubbleType: 'permission' | 'waiting' | null,
  waitingAwaitingInput: boolean,
): string {
  if (bubbleType === 'permission') return 'Needs approval';
  // Only the idle case ("Waiting for input") gets a dedicated label. A finished
  // turn (Stop, waitingAwaitingInput=false) falls through so the checkmark alone
  // signals "done", same as the original behavior.
  if (bubbleType === 'waiting' && waitingAwaitingInput) return WAITING_INPUT_ACTIVITY_TEXT;

  const tools = agentTools[agentId];
  if (tools && tools.length > 0) {
    // Find the latest non-done tool
    const activeTool = [...tools].reverse().find((t) => !t.done);
    if (activeTool) {
      if (activeTool.permissionWait) return 'Needs approval';
      return activeTool.status;
    }
    // All tools done but agent still active (mid-turn) — keep showing last tool status
    if (isActive) {
      const lastTool = tools[tools.length - 1];
      if (lastTool) return lastTool.status;
    }
  }

  return 'Idle';
}

/** Derive the activity string shown for any character — lead, teammate,
 *  headless agent, or sub-agent. `isSelected` only matters for sub-agents:
 *  hover shows the subtask title, selecting reveals its live tool activity. */
export function computeActivityText(
  id: number,
  ch: Pick<Character, 'bubbleType' | 'waitingAwaitingInput' | 'isSubagent' | 'isActive'>,
  agentTools: Record<number, ToolActivity[]>,
  subagentTools: Record<number, Record<string, ToolActivity[]>>,
  subagentCharacters: SubagentCharacter[],
  isSelected: boolean,
): string {
  if (ch.bubbleType === 'waiting' && ch.waitingAwaitingInput) {
    return WAITING_INPUT_ACTIVITY_TEXT;
  }
  if (ch.isSubagent) {
    if (ch.bubbleType === 'permission') return 'Needs approval';
    const sub = subagentCharacters.find((s) => s.id === id);
    const rows = sub ? subagentTools[sub.parentAgentId]?.[sub.parentToolId] : undefined;
    const activeRow = isSelected && rows ? [...rows].reverse().find((t) => !t.done) : undefined;
    return activeRow?.status ?? (sub?.label || 'Subtask');
  }
  return getAgentActivityText(
    id,
    agentTools,
    ch.isActive,
    ch.bubbleType,
    ch.waitingAwaitingInput ?? false,
  );
}
