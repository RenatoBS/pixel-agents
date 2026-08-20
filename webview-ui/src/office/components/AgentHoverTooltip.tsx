import { useEffect, useRef, useState } from 'react';

import {
  AGENT_HOVER_TOOLTIP_DELAY_MS,
  AGENT_HOVER_TOOLTIP_LIFT_PX,
  AGENT_HOVER_TOOLTIP_Z_INDEX,
  CHARACTER_SITTING_OFFSET_PX,
  CONTEXT_GAUGE_BG,
  CONTEXT_GAUGE_HEIGHT_PX,
  providerDisplayLabel,
  TOOL_OVERLAY_VERTICAL_OFFSET,
} from '../../constants.js';
import type { SubagentCharacter } from '../../hooks/useExtensionMessages.js';
import type { OfficeState } from '../engine/officeState.js';
import { computeActivityText, getFuelColor } from '../toolUtils.js';
import type { ToolActivity } from '../types.js';
import { CharacterState, TILE_SIZE } from '../types.js';

interface AgentHoverTooltipProps {
  officeState: OfficeState;
  agentTools: Record<number, ToolActivity[]>;
  subagentTools: Record<number, Record<string, ToolActivity[]>>;
  subagentCharacters: SubagentCharacter[];
  containerRef: React.RefObject<HTMLDivElement | null>;
  zoom: number;
  panRef: React.RefObject<{ x: number; y: number }>;
  /** Suppressed while the layout editor is active — hover tracking pauses
   *  there (OfficeCanvas stops updating hoveredAgentId in edit mode). */
  isEditMode: boolean;
}

/**
 * Rich hover card that opens after the mouse rests on a character for
 * AGENT_HOVER_TOOLTIP_DELAY_MS. Purely additive to ToolOverlay's instant
 * activity panel — summarizes activity, folder, model, and context usage in
 * one place instead of requiring a click into the Usage modal.
 */
export function AgentHoverTooltip({
  officeState,
  agentTools,
  subagentTools,
  subagentCharacters,
  containerRef,
  zoom,
  panRef,
  isEditMode,
}: AgentHoverTooltipProps) {
  const [visibleId, setVisibleId] = useState<number | null>(null);
  const hoverIdRef = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Watch officeState.hoveredAgentId (imperative) and arm/disarm the delay
  // timer whenever the hovered character changes.
  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
    let rafId = 0;
    const poll = () => {
      const currentId = isEditMode ? null : officeState.hoveredAgentId;
      if (currentId !== hoverIdRef.current) {
        hoverIdRef.current = currentId;
        clearTimer();
        setVisibleId(null);
        if (currentId !== null) {
          timerRef.current = setTimeout(() => {
            if (hoverIdRef.current === currentId) setVisibleId(currentId);
          }, AGENT_HOVER_TOOLTIP_DELAY_MS);
        }
      }
      rafId = requestAnimationFrame(poll);
    };
    rafId = requestAnimationFrame(poll);
    return () => {
      cancelAnimationFrame(rafId);
      clearTimer();
    };
  }, [officeState, isEditMode]);

  // Once shown, keep tracking the character/camera each frame (pan, follow,
  // walking) so the card doesn't drift off its anchor.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (visibleId === null) return;
    let rafId = 0;
    const tick = () => {
      setTick((n) => n + 1);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [visibleId]);

  if (visibleId === null) return null;
  const ch = officeState.characters.get(visibleId);
  if (!ch) return null;
  // Mouse moved off the character entirely (not just a same-frame gap) —
  // handled by the poll effect above; this only guards a stale render.
  if (officeState.hoveredAgentId !== visibleId) return null;

  const el = containerRef.current;
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const canvasW = Math.round(rect.width * dpr);
  const canvasH = Math.round(rect.height * dpr);
  const layout = officeState.getLayout();
  const mapW = layout.cols * TILE_SIZE * zoom;
  const mapH = layout.rows * TILE_SIZE * zoom;
  const deviceOffsetX = Math.floor((canvasW - mapW) / 2) + Math.round(panRef.current.x);
  const deviceOffsetY = Math.floor((canvasH - mapH) / 2) + Math.round(panRef.current.y);

  const sittingOffset = ch.state === CharacterState.TYPE ? CHARACTER_SITTING_OFFSET_PX : 0;
  const screenX = (deviceOffsetX + ch.x * zoom) / dpr;
  const headScreenY =
    (deviceOffsetY + (ch.y + sittingOffset - TOOL_OVERLAY_VERTICAL_OFFSET) * zoom) / dpr;
  const screenY = headScreenY - AGENT_HOVER_TOOLTIP_LIFT_PX;

  const activityText = computeActivityText(
    visibleId,
    ch,
    agentTools,
    subagentTools,
    subagentCharacters,
    officeState.selectedAgentId === visibleId,
  );

  // A sub-agent has no session (and no model/context) of its own — it's a
  // watched tool call inside the parent's turn, so fall back to the parent
  // for the fields that describe the underlying agent rather than the task.
  const parentCh =
    ch.isSubagent && ch.parentAgentId !== null
      ? officeState.characters.get(ch.parentAgentId)
      : undefined;
  const subagent = ch.isSubagent ? subagentCharacters.find((sub) => sub.id === visibleId) : undefined;
  const folderName = ch.folderName ?? parentCh?.folderName;
  const model = ch.model ?? parentCh?.model;
  const contextTokens = ch.isSubagent ? (parentCh?.contextTokens ?? 0) : ch.contextTokens;
  const maxContextTokens = ch.isSubagent ? (parentCh?.maxContextTokens ?? 0) : ch.maxContextTokens;
  const hasContext = contextTokens > 0;
  const contextRatio = hasContext ? contextTokens / maxContextTokens : 0;
  const nameLine = ch.isTeamLead
    ? 'LEAD'
    : ch.isSubagent
      ? `[s] ${parentCh?.label || subagent?.label || providerDisplayLabel(parentCh?.providerId)}`
      : ch.leadAgentId !== undefined
        ? `[s] ${ch.label || ch.agentName || providerDisplayLabel(ch.providerId)}`
        : ch.agentName || ch.label || 'Agent';

  return (
    <div
      className="absolute flex flex-col items-center -translate-x-1/2"
      style={{ left: screenX, top: screenY, pointerEvents: 'none', zIndex: AGENT_HOVER_TOOLTIP_Z_INDEX }}
      data-testid="agent-hover-tooltip"
      data-agent-id={visibleId}
    >
      <div className="pixel-panel px-10 py-8 whitespace-nowrap min-w-[180px]">
        <div className="text-sm font-bold text-accent-bright overflow-hidden text-ellipsis mb-4">
          {nameLine}
        </div>
        <dl className="flex flex-col gap-2 m-0">
          <div className="flex gap-6 items-baseline">
            <dt className="text-2xs text-text-muted shrink-0">Activity</dt>
            <dd className="text-xs m-0 overflow-hidden text-ellipsis">{activityText}</dd>
          </div>
          {folderName && (
            <div className="flex gap-6 items-baseline">
              <dt className="text-2xs text-text-muted shrink-0">Folder</dt>
              <dd className="text-xs m-0 overflow-hidden text-ellipsis">{folderName}</dd>
            </div>
          )}
          <div className="flex gap-6 items-baseline">
            <dt className="text-2xs text-text-muted shrink-0">Model</dt>
            <dd className="text-xs m-0 overflow-hidden text-ellipsis">{model ?? '—'}</dd>
          </div>
          {hasContext && (
            <div className="flex flex-col gap-2">
              <div className="flex gap-6 items-baseline justify-between">
                <dt className="text-2xs text-text-muted shrink-0">Tokens</dt>
                <dd className="text-2xs m-0">
                  {Math.round(contextTokens / 1000)}k / {Math.round(maxContextTokens / 1000)}k
                  {` (${Math.round(contextRatio * 100)}%)`}
                </dd>
              </div>
              <div
                style={{ width: '100%', height: CONTEXT_GAUGE_HEIGHT_PX, background: CONTEXT_GAUGE_BG }}
              >
                <div
                  style={{
                    width: `${Math.min(contextRatio * 100, 100)}%`,
                    height: '100%',
                    background: getFuelColor(contextRatio),
                  }}
                />
              </div>
            </div>
          )}
        </dl>
      </div>
    </div>
  );
}
