import { useEffect, useState } from 'react';

import { CONTEXT_GAUGE_BG, USAGE_GAUGE_HEIGHT_PX, USAGE_MODAL_POLL_MS } from '../constants.js';
import type { OfficeState } from '../office/engine/officeState.js';
import { PROVIDER_BADGE_STYLES } from '../office/engine/renderer.js';
import { getFuelColor } from '../office/toolUtils.js';
import { Modal } from './ui/Modal.js';

interface UsageModalProps {
  isOpen: boolean;
  onClose: () => void;
  agents: number[];
  officeState: OfficeState;
}

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
};

/** Order groups the same way the launch dropdown lists providers, so the
 *  modal reads consistently with the rest of the UI. Unknown provider ids
 *  (future providers) sort after the known three. */
const PROVIDER_ORDER = ['claude', 'cursor', 'codex'];

function formatTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function UsageModal({ isOpen, onClose, agents, officeState }: UsageModalProps) {
  // officeState.characters is imperative game state, not React state — poll
  // while open to pick up agentContextUsage updates as they arrive, mirroring
  // DebugView's diagnostics-polling pattern.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!isOpen) return;
    const interval = setInterval(() => setTick((n) => n + 1), USAGE_MODAL_POLL_MS);
    return () => clearInterval(interval);
  }, [isOpen]);

  if (!isOpen) return null;

  const groups = new Map<string, number[]>();
  for (const id of agents) {
    const ch = officeState.characters.get(id);
    if (!ch || ch.isSubagent) continue;
    const providerId = ch.providerId ?? 'claude';
    const list = groups.get(providerId);
    if (list) list.push(id);
    else groups.set(providerId, [id]);
  }
  const orderedProviders = [...groups.keys()].sort((a, b) => {
    const ia = PROVIDER_ORDER.indexOf(a);
    const ib = PROVIDER_ORDER.indexOf(b);
    return (ia === -1 ? PROVIDER_ORDER.length : ia) - (ib === -1 ? PROVIDER_ORDER.length : ib);
  });

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Usage" className="w-md max-w-[90vw]">
      <div className="flex flex-col gap-10 px-10 pb-6 max-h-[60vh] overflow-y-auto">
        {orderedProviders.length === 0 && (
          <div className="text-sm text-text-muted py-8 text-center">No active agents.</div>
        )}
        {orderedProviders.map((providerId) => {
          const ids = groups.get(providerId) ?? [];
          const badge = PROVIDER_BADGE_STYLES[providerId];
          return (
            <div key={providerId} className="flex flex-col gap-4">
              <div className="flex items-center gap-6">
                <span
                  className="w-10 h-10 rounded-none inline-block shrink-0"
                  style={{ background: badge?.bg ?? 'var(--color-border)' }}
                />
                <span className="text-lg font-bold">
                  {PROVIDER_LABELS[providerId] ?? providerId}
                </span>
                <span className="text-xs text-text-muted">
                  {ids.length} agent{ids.length === 1 ? '' : 's'}
                </span>
              </div>
              <div className="flex flex-col gap-6 pl-16">
                {ids.map((id) => {
                  const ch = officeState.characters.get(id);
                  if (!ch) return null;
                  const label = ch.label ?? ch.folderName ?? `Agent #${id}`;
                  const roleTag = ch.isTeamLead ? 'LEAD' : ch.agentName || null;
                  const hasData = ch.contextTokens > 0;
                  const ratio = hasData ? ch.contextTokens / ch.maxContextTokens : 0;
                  const pct = Math.round(ratio * 100);
                  return (
                    <div key={id} className="flex flex-col gap-2">
                      <div className="flex items-center justify-between gap-6">
                        <span className="text-sm overflow-hidden text-ellipsis whitespace-nowrap">
                          {label}
                          {roleTag && (
                            <span className="ml-4 text-2xs text-text-muted">{roleTag}</span>
                          )}
                        </span>
                        {hasData ? (
                          <span className="text-2xs text-text-muted shrink-0">
                            {pct}% · {formatTokens(ch.contextTokens)}/
                            {formatTokens(ch.maxContextTokens)}
                          </span>
                        ) : (
                          <span className="text-2xs text-text-muted shrink-0">No data yet</span>
                        )}
                      </div>
                      <div
                        style={{
                          width: '100%',
                          height: USAGE_GAUGE_HEIGHT_PX,
                          background: CONTEXT_GAUGE_BG,
                        }}
                        data-testid="usage-modal-gauge"
                        data-context-pct={hasData ? pct : undefined}
                      >
                        {hasData && (
                          <div
                            style={{
                              width: `${Math.min(ratio * 100, 100)}%`,
                              height: '100%',
                              background: getFuelColor(ratio),
                            }}
                          />
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </Modal>
  );
}
