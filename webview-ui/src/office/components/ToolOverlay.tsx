import { useEffect, useState } from 'react';

import { Button } from '../../components/ui/Button.js';
import {
  AGENT_LABEL_PANEL_GAP_PX,
  AGENT_LABEL_PANEL_VERTICAL_LIFT_PX,
  AGENT_LABEL_VERTICAL_LIFT_PX,
  AGENT_NAME_LABEL_BACKGROUND,
  AGENT_NAME_LABEL_BORDER,
  AGENT_NAME_LABEL_BOX_SHADOW,
  AGENT_NAME_LABEL_TEXT_SHADOW,
  CHARACTER_SITTING_OFFSET_PX,
  CONTEXT_GAUGE_BG,
  CONTEXT_GAUGE_HEIGHT_PX,
  CONTEXT_GAUGE_WIDTH_PX,
  providerDisplayLabel,
  providerLabelColor,
  TEAM_LEAD_COLOR,
  TEAM_ROLE_COLOR,
  TOOL_OVERLAY_VERTICAL_OFFSET,
} from '../../constants.js';
import type { SubagentCharacter } from '../../hooks/useExtensionMessages.js';
import type { OfficeState } from '../engine/officeState.js';
import { computeActivityText, getFuelColor } from '../toolUtils.js';
import type { ToolActivity } from '../types.js';
import { CharacterState, TILE_SIZE } from '../types.js';

interface ToolOverlayProps {
  officeState: OfficeState;
  agents: number[];
  agentTools: Record<number, ToolActivity[]>;
  subagentTools: Record<number, Record<string, ToolActivity[]>>;
  subagentCharacters: SubagentCharacter[];
  containerRef: React.RefObject<HTMLDivElement | null>;
  zoom: number;
  panRef: React.RefObject<{ x: number; y: number }>;
  onCloseAgent: (id: number) => void;
  alwaysShowOverlay: boolean;
}

export function ToolOverlay({
  officeState,
  agents,
  agentTools,
  subagentTools,
  subagentCharacters,
  containerRef,
  zoom,
  panRef,
  onCloseAgent,
  alwaysShowOverlay,
}: ToolOverlayProps) {
  const [, setTick] = useState(0);
  useEffect(() => {
    let rafId = 0;
    const tick = () => {
      setTick((n) => n + 1);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, []);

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

  const selectedId = officeState.selectedAgentId;
  const hoveredId = officeState.hoveredAgentId;

  // All character IDs
  const allIds = [...agents, ...subagentCharacters.map((s) => s.id)];

  return (
    <>
      {allIds.map((id) => {
        const ch = officeState.characters.get(id);
        if (!ch) return null;

        const isSelected = selectedId === id;
        const isHovered = hoveredId === id;
        const isSub = ch.isSubagent;
        const parentCh =
          isSub && ch.parentAgentId !== null
            ? officeState.characters.get(ch.parentAgentId)
            : undefined;
        const subagent = isSub ? subagentCharacters.find((sub) => sub.id === id) : undefined;
        const isSpawnedCharacter = isSub || ch.leadAgentId !== undefined;
        // Spawned characters are explicitly tagged as sub-agents. A transient
        // Task sub-agent inherits its parent's name when available; named
        // teammates keep their own role name.
        const spawnedName = isSub
          ? parentCh?.label || subagent?.label || providerDisplayLabel(parentCh?.providerId)
          : ch.label || ch.agentName || providerDisplayLabel(ch.providerId);
        const displayLabel = isSpawnedCharacter
          ? `[s] ${spawnedName}`
          : ch.label || providerDisplayLabel(ch.providerId);
        const hasLabel = true;
        const showPanel = alwaysShowOverlay || isSelected || isHovered;

        // Activity panel: hovered, selected, or always-show. A user-assigned
        // name stays above the head even when the panel is hidden.
        if (!showPanel && !hasLabel) return null;

        // Position above character
        const sittingOffset = ch.state === CharacterState.TYPE ? CHARACTER_SITTING_OFFSET_PX : 0;
        const screenX = (deviceOffsetX + ch.x * zoom) / dpr;
        const screenY =
          (deviceOffsetY + (ch.y + sittingOffset - TOOL_OVERLAY_VERTICAL_OFFSET) * zoom) / dpr;

        // A "Done" agent (finished turn: waiting bubble without awaitingInput)
        // shows ONLY its floating green checkmark bubble, never the label panel
        // (the panel would cover the bubble). Render an empty positioned marker
        // so overlay counts stay stable and hover/select can still bring the
        // panel back. A user-assigned name still renders as a compact nameplate.
        const isDone = ch.bubbleType === 'waiting' && !ch.waitingAwaitingInput;
        if (!showPanel || (isDone && !isSelected && !isHovered)) {
          return (
            <div
              key={id}
              className="absolute flex flex-col items-center -translate-x-1/2"
              style={{ left: screenX, top: screenY, pointerEvents: 'none' }}
              data-testid="agent-overlay"
              data-agent-id={id}
            >
              {hasLabel && (
                <div
                  className="whitespace-nowrap max-w-2xs overflow-hidden text-ellipsis text-sm"
                  style={{
                    transform: `translateY(-${AGENT_LABEL_VERTICAL_LIFT_PX}px)`,
                    fontWeight: 'bold',
                    fontSize: '22px',
                    color: providerLabelColor(ch.providerId),
                    backgroundColor: AGENT_NAME_LABEL_BACKGROUND,
                    border: AGENT_NAME_LABEL_BORDER,
                    boxShadow: AGENT_NAME_LABEL_BOX_SHADOW,
                    padding: '1px 4px 2px',
                    textShadow: AGENT_NAME_LABEL_TEXT_SHADOW,
                  }}
                  data-testid="agent-label"
                >
                  {displayLabel}
                </div>
              )}
            </div>
          );
        }

        // Get activity text
        const subHasPermission = isSub && ch.bubbleType === 'permission';
        const activityText = computeActivityText(
          id,
          ch,
          agentTools,
          subagentTools,
          subagentCharacters,
          isSelected,
        );

        // Determine dot color
        const tools = agentTools[id];
        const hasPermission = subHasPermission || tools?.some((t) => t.permissionWait && !t.done);
        const hasActiveTools = tools?.some((t) => !t.done);
        const isActive = ch.isActive;
        const hasWaiting = ch.bubbleType === 'waiting';

        let dotColor: string | null = null;
        if (hasPermission || hasWaiting) {
          dotColor = 'var(--color-status-permission)';
        } else if (isActive && hasActiveTools) {
          dotColor = 'var(--color-status-active)';
        }

        // Team info
        const teamRoleLabel = ch.isTeamLead ? 'LEAD' : ch.agentName || null;
        const showFolderName = ch.isActive && !!ch.folderName;
        const hasExtraLines = !!(showFolderName || teamRoleLabel);

        // Context gauge. Every agent gets one — lead, teammate, adopted,
        // headless — as soon as it has taken a turn. Sub-agents never do: they
        // have no session of their own, so contextTokens stays 0.
        const contextRatio = ch.contextTokens / ch.maxContextTokens;
        const showContextGauge = !isSub && ch.contextTokens > 0;

        return (
          <div
            key={id}
            className="absolute flex flex-col items-center -translate-x-1/2"
            style={{
              left: screenX,
              top: screenY - (hasExtraLines ? 34 : 28),
              pointerEvents: isSelected ? 'auto' : 'none',
              opacity: alwaysShowOverlay && !isSelected && !isHovered ? (isSub ? 0.5 : 0.75) : 1,
              zIndex: isSelected ? 42 : 41,
            }}
            data-testid="agent-overlay"
            data-agent-id={id}
          >
            {hasLabel && (
              <div
                className="whitespace-nowrap max-w-2xs overflow-hidden text-ellipsis text-sm"
                style={{
                  position: 'absolute',
                  bottom: '100%',
                  left: '50%',
                  transform: 'translateX(-50%)',
                  marginBottom: AGENT_LABEL_PANEL_GAP_PX + AGENT_LABEL_PANEL_VERTICAL_LIFT_PX,
                  fontWeight: 'bold',
                  fontSize: '22px',
                  color: providerLabelColor(ch.providerId),
                  backgroundColor: AGENT_NAME_LABEL_BACKGROUND,
                  border: AGENT_NAME_LABEL_BORDER,
                  boxShadow: AGENT_NAME_LABEL_BOX_SHADOW,
                  padding: '1px 4px 2px',
                  textShadow: AGENT_NAME_LABEL_TEXT_SHADOW,
                }}
                data-testid="agent-label"
              >
                {displayLabel}
              </div>
            )}
            <div className="flex items-center border-border px-8 pt-2 pb-4 gap-5 pixel-panel whitespace-nowrap max-w-2xs">
              {dotColor && (
                <span
                  className={`w-6 h-6 rounded-full shrink-0 ${isActive && !hasPermission && !hasWaiting ? 'pixel-pulse' : ''}`}
                  style={{ background: dotColor }}
                />
              )}
              <div className="flex flex-col gap-0 overflow-hidden">
                {teamRoleLabel && (
                  <span
                    className="overflow-hidden text-ellipsis block leading-none"
                    style={{
                      fontSize: '18px',
                      color: ch.isTeamLead ? TEAM_LEAD_COLOR : TEAM_ROLE_COLOR,
                      fontWeight: ch.isTeamLead ? 'bold' : undefined,
                    }}
                  >
                    {teamRoleLabel}
                  </span>
                )}
                <span
                  className="overflow-hidden text-ellipsis block leading-none"
                  style={{
                    fontSize: isSub ? '22px' : '24px',
                    fontStyle: isSub ? 'italic' : undefined,
                  }}
                >
                  {activityText}
                </span>
                {showFolderName && (
                  <span className="text-2xs leading-none overflow-hidden text-ellipsis block">
                    {ch.folderName}
                  </span>
                )}
              </div>
              {isSelected && !isSub && (
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseAgent(id);
                  }}
                  title="Close agent"
                  className="ml-2 shrink-0 leading-none"
                >
                  ×
                </Button>
              )}
            </div>
            {showContextGauge && (
              <div
                style={{
                  width: CONTEXT_GAUGE_WIDTH_PX,
                  height: CONTEXT_GAUGE_HEIGHT_PX,
                  background: CONTEXT_GAUGE_BG,
                  marginTop: 2,
                }}
                title={`${Math.round(contextRatio * 100)}% context used (${(ch.contextTokens / 1000).toFixed(0)}k of ${(ch.maxContextTokens / 1000).toFixed(0)}k tokens)`}
                data-testid="context-gauge"
                data-context-pct={Math.round(contextRatio * 100)}
              >
                <div
                  style={{
                    width: `${Math.min(contextRatio * 100, 100)}%`,
                    height: '100%',
                    background: getFuelColor(contextRatio),
                  }}
                />
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
