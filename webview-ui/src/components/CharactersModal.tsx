import { useEffect, useState } from 'react';

import { USAGE_MODAL_POLL_MS } from '../constants.js';
import type { OfficeState } from '../office/engine/officeState.js';
import { transport } from '../transport/index.js';
import { Button } from './ui/Button.js';
import { Modal } from './ui/Modal.js';

interface ArchivedAgentSummary {
  id: number;
  label?: string;
  folderName?: string;
  providerId: string;
  isExternal?: boolean;
  archivedAt: number;
}

interface CharactersModalProps {
  isOpen: boolean;
  onClose: () => void;
  agents: number[];
  officeState: OfficeState;
  onSelectAgent: (id: number) => void;
  onFocusAgent: (id: number) => void;
  onCloseAgent: (id: number) => void;
}

function formatTimeAgo(ms: number): string {
  if (!ms) return 'unknown';
  const seconds = Math.round((Date.now() - ms) / 1000);
  if (seconds < 2) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

/**
 * One roster, two sections: active characters (from imperative
 * officeState.characters, same as this used to be ActiveCharactersModal)
 * above a divider, archived ones (from requestArchivedAgents/archivedAgents,
 * same as ArchivedCharactersModal) below. Merged from those two on request --
 * one toolbar entry instead of two.
 */
export function CharactersModal({
  isOpen,
  onClose,
  agents,
  officeState,
  onSelectAgent,
  onFocusAgent,
  onCloseAgent,
}: CharactersModalProps) {
  // Active section: officeState.characters is imperative game state, not
  // React state -- poll while open (same pattern DebugView's diagnostics use).
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!isOpen) return;
    const interval = setInterval(() => setTick((n) => n + 1), USAGE_MODAL_POLL_MS);
    return () => clearInterval(interval);
  }, [isOpen]);

  // Archived section: self-contained "request on open, listen for the
  // response" pattern, same as the original ArchivedCharactersModal.
  const [archived, setArchived] = useState<ArchivedAgentSummary[]>([]);
  // Inline two-click confirm for the permanent Remove action -- NOT
  // window.confirm(): VS Code's webview sandbox blocks synchronous dialogs
  // (confirm/alert/prompt just no-op, no popup ever appears), so a guard
  // built on window.confirm() silently does nothing on every click there.
  const [pendingRemoveId, setPendingRemoveId] = useState<number | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setPendingRemoveId(null);
    transport.send({ type: 'requestArchivedAgents' });
  }, [isOpen]);

  useEffect(() => {
    return transport.onMessage((msg) => {
      if (msg.type === 'archivedAgents') {
        setArchived(msg.agents as ArchivedAgentSummary[]);
      } else if (msg.type === 'agentClosed') {
        // A fresh archive while this modal happens to be open -- re-request
        // rather than guessing the new entry's fields.
        if (isOpen) transport.send({ type: 'requestArchivedAgents' });
      } else if (msg.type === 'agentUnarchived') {
        const id = msg.id as number;
        setArchived((prev) => prev.filter((a) => a.id !== id));
      }
    });
  }, [isOpen]);

  if (!isOpen) return null;

  const activeRows = agents
    .map((id) => officeState.characters.get(id))
    .filter((ch): ch is NonNullable<typeof ch> => !!ch && !ch.isSubagent);

  const handleUnarchive = (id: number) => {
    transport.send({ type: 'unarchiveAgent', id });
    setArchived((prev) => prev.filter((a) => a.id !== id));
  };

  const handleConfirmRemove = (id: number) => {
    transport.send({ type: 'removeArchivedAgent', id });
    setArchived((prev) => prev.filter((a) => a.id !== id));
    setPendingRemoveId(null);
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Characters" className="w-md max-w-[90vw]">
      <div className="flex flex-col gap-6 px-10 pb-6 max-h-[70vh] overflow-y-auto">
        <div className="text-lg font-bold">Active</div>
        {activeRows.length === 0 && (
          <div className="text-sm text-text-muted py-4 text-center">No active agents.</div>
        )}
        {activeRows.map((ch) => {
          const label = ch.label ?? ch.folderName ?? `Agent #${ch.id}`;
          const roleTag = ch.isTeamLead ? 'LEAD' : ch.agentName || null;
          return (
            <div
              key={ch.id}
              className="rounded-none py-6 px-8 border-2 border-border cursor-pointer"
              onClick={() => {
                onSelectAgent(ch.id);
                onClose();
              }}
            >
              <span className="flex items-center justify-between gap-6">
                <span className="text-lg overflow-hidden text-ellipsis whitespace-nowrap">
                  {label}
                  {roleTag && <span className="ml-4 text-2xs text-text-muted">{roleTag}</span>}
                </span>
                <span className="flex items-center gap-2 shrink-0">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={!ch.terminalAvailable}
                    onClick={(e) => {
                      e.stopPropagation();
                      onFocusAgent(ch.id);
                      onClose();
                    }}
                    title={ch.terminalAvailable ? 'Focus terminal' : 'No terminal available'}
                  >
                    Focus
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-danger"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseAgent(ch.id);
                    }}
                    title="Close (archive) agent"
                  >
                    Close
                  </Button>
                </span>
              </span>
            </div>
          );
        })}

        <div className="border-t-2 border-border my-4" />

        <div className="text-lg font-bold">Archived</div>
        {archived.length === 0 && (
          <div className="text-sm text-text-muted py-4 text-center">No archived agents.</div>
        )}
        {archived.map((a) => {
          const label = a.label ?? a.folderName ?? `Agent #${a.id}`;
          return (
            <div key={a.id} className="rounded-none py-6 px-8 border-2 border-border">
              <span className="flex items-center justify-between gap-6">
                <span className="flex flex-col overflow-hidden">
                  <span className="text-lg overflow-hidden text-ellipsis whitespace-nowrap">
                    {label}
                  </span>
                  <span className="text-2xs text-text-muted">
                    {a.providerId} · archived {formatTimeAgo(a.archivedAt)}
                  </span>
                </span>
                <span className="flex items-center gap-2 shrink-0">
                  {pendingRemoveId === a.id ? (
                    <>
                      <span className="text-2xs text-danger">Remove permanently?</span>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setPendingRemoveId(null)}
                        title="Cancel"
                      >
                        Cancel
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-danger"
                        onClick={() => handleConfirmRemove(a.id)}
                        title="Confirm permanent removal"
                      >
                        Confirm
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => handleUnarchive(a.id)}
                        title="Restore to the office"
                      >
                        Restore
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-danger"
                        onClick={() => setPendingRemoveId(a.id)}
                        title="Permanently remove -- cannot be undone"
                      >
                        Remove
                      </Button>
                    </>
                  )}
                </span>
              </span>
            </div>
          );
        })}
      </div>
    </Modal>
  );
}
