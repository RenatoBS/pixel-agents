import type { AgentCandidateSummary } from '../hooks/useExtensionMessages.js';
import { Button } from './ui/Button.js';
import { Modal } from './ui/Modal.js';

interface DiscoveredSessionsModalProps {
  isOpen: boolean;
  onClose: () => void;
  candidates: AgentCandidateSummary[];
  onAccept: (candidateId: string) => void;
  onDismiss: (candidateId: string) => void;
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
 * Lists sessions Pixel Agents detected but did NOT create a character for --
 * a session it didn't launch (via hook or scan) now needs the user to say
 * yes or no before it becomes an agent (see server/src/agentCandidates.ts).
 * Unlike CharactersModal's self-contained archived-agent fetch, state is
 * threaded down from App.tsx (via useExtensionMessages) rather than owned
 * here: BottomToolbar needs the same
 * count for its badge, so a single subscription is the source of truth for
 * both instead of two components independently requesting/listening.
 */
export function DiscoveredSessionsModal({
  isOpen,
  onClose,
  candidates,
  onAccept,
  onDismiss,
}: DiscoveredSessionsModalProps) {
  if (!isOpen) return null;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Discovered Sessions"
      className="w-md max-w-[90vw]"
    >
      <div className="flex flex-col gap-6 px-10 pb-6 max-h-[60vh] overflow-y-auto">
        {candidates.length === 0 && (
          <div className="text-sm text-text-muted py-8 text-center">
            No sessions awaiting confirmation.
          </div>
        )}
        {candidates.map((c) => {
          const label = c.folderName ?? `Session ${c.candidateId.slice(0, 8)}`;
          return (
            <div key={c.candidateId} className="rounded-none py-6 px-8 border-2 border-border">
              <span className="flex items-center justify-between gap-6">
                <span className="flex flex-col overflow-hidden">
                  <span className="text-lg overflow-hidden text-ellipsis whitespace-nowrap">
                    {label}
                  </span>
                  <span className="text-2xs text-text-muted">
                    {c.providerId ?? 'unknown provider'} · detected {formatTimeAgo(c.detectedAt)}
                  </span>
                </span>
                <span className="flex gap-4 shrink-0">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => onDismiss(c.candidateId)}
                    title="Ignore this session"
                  >
                    Dismiss
                  </Button>
                  <Button
                    variant="accent"
                    size="sm"
                    onClick={() => onAccept(c.candidateId)}
                    title="Add this session as an agent"
                  >
                    Accept
                  </Button>
                </span>
              </span>
            </div>
          );
        })}
      </div>
    </Modal>
  );
}
