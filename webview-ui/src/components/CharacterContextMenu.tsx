import { useEffect, useRef, useState } from 'react';

import { CONTEXT_MENU_EDGE_MARGIN_PX, CONTEXT_MENU_Z_INDEX } from '../constants.js';
import type { Character } from '../office/types.js';
import { isBrowserRuntime } from '../runtime.js';
import { DropdownItem } from './ui/Dropdown.js';

export interface CharacterContextMenuState {
  id: number;
  x: number;
  y: number;
}

interface CharacterContextMenuProps {
  menu: CharacterContextMenuState;
  character: Character | undefined;
  onClose: () => void;
  onOpenConversation: (id: number) => void;
  onFocusTerminal: (id: number) => void;
  onOpenSummary: (id: number) => void;
  onOpenTranscript: (id: number) => void;
  onOpenInEditorTab: (id: number) => void;
  onOpenInEditorTabRight: (id: number) => void;
  onEdit: (id: number) => void;
  onGoToSeat: (id: number) => void;
  onCloseAgent: (id: number) => void;
}

export function CharacterContextMenu({
  menu,
  character,
  onClose,
  onOpenConversation,
  onFocusTerminal,
  onOpenSummary,
  onOpenTranscript,
  onOpenInEditorTab,
  onOpenInEditorTabRight,
  onEdit,
  onGoToSeat,
  onCloseAgent,
}: CharacterContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [showMore, setShowMore] = useState(false);

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  useEffect(() => {
    setShowMore(false);
  }, [menu.id]);

  if (!character) return null;

  const isSub = character.isSubagent;
  const canOpenConversation = !isBrowserRuntime;
  // `isHeadless` is a visual cue and can be stale during restore/linking. The
  // host reports terminal availability from the real Terminal reference.
  const hasTerminal = character.terminalAvailable ?? !character.isHeadless;
  const canFocusTerminal = hasTerminal;
  const canOpenInEditorTab = !isBrowserRuntime && hasTerminal;
  const canOpenInEditorTabRight = !isBrowserRuntime && hasTerminal;
  const canOpenSummary = !isBrowserRuntime;
  const canOpenTranscript = !isBrowserRuntime;
  const canEdit = !isSub;
  const canGoToSeat = !isSub && !!character.seatId;
  const canClose = !isSub;
  const hasMoreActions =
    canOpenTranscript || canFocusTerminal || canOpenInEditorTabRight || canGoToSeat || canClose;

  // Docked to the top-right corner of the screen -- always in the same fixed
  // spot regardless of where the character was clicked.
  return (
    <div
      ref={menuRef}
      className="fixed pixel-panel p-4 min-w-160"
      style={{
        right: CONTEXT_MENU_EDGE_MARGIN_PX,
        top: CONTEXT_MENU_EDGE_MARGIN_PX,
        zIndex: CONTEXT_MENU_Z_INDEX,
      }}
      data-testid="character-context-menu"
      data-agent-id={menu.id}
    >
      {canOpenConversation && (
        <DropdownItem
          onClick={() => {
            onOpenConversation(character.id);
            onClose();
          }}
        >
          Open extension
        </DropdownItem>
      )}
      {canOpenInEditorTab && (
        <DropdownItem
          onClick={() => {
            onOpenInEditorTab(character.id);
            onClose();
          }}
        >
          Terminal in Tab
        </DropdownItem>
      )}
      {canOpenSummary && (
        <DropdownItem
          onClick={() => {
            onOpenSummary(character.id);
            onClose();
          }}
        >
          Summary
        </DropdownItem>
      )}
      {canEdit && (
        <DropdownItem
          onClick={() => {
            onEdit(character.id);
            onClose();
          }}
        >
          Edit agent
        </DropdownItem>
      )}
      {hasMoreActions && (
        <>
          <DropdownItem onClick={() => setShowMore((current) => !current)}>
            {showMore ? 'Less' : 'More'}
          </DropdownItem>
          {showMore && (
            <>
              {canOpenTranscript && (
                <DropdownItem
                  onClick={() => {
                    onOpenTranscript(character.id);
                    onClose();
                  }}
                >
                  History
                </DropdownItem>
              )}
              {canFocusTerminal && (
                <DropdownItem
                  onClick={() => {
                    onFocusTerminal(character.id);
                    onClose();
                  }}
                >
                  Focus terminal
                </DropdownItem>
              )}
              {canOpenInEditorTabRight && (
                <DropdownItem
                  onClick={() => {
                    onOpenInEditorTabRight(character.id);
                    onClose();
                  }}
                >
                  Terminal in Right
                </DropdownItem>
              )}
              {canGoToSeat && (
                <DropdownItem
                  onClick={() => {
                    onGoToSeat(character.id);
                    onClose();
                  }}
                >
                  Go to seat
                </DropdownItem>
              )}
              {canClose && (
                <DropdownItem
                  onClick={() => {
                    onCloseAgent(character.id);
                    onClose();
                  }}
                  className="text-danger"
                >
                  Close
                </DropdownItem>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
