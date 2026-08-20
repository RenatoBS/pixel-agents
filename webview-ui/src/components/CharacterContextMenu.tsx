import { useEffect, useRef } from 'react';

import {
  CONTEXT_MENU_EDGE_MARGIN_PX,
  CONTEXT_MENU_ESTIMATED_HEIGHT_PX,
  CONTEXT_MENU_Z_INDEX,
} from '../constants.js';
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
  onRename: (id: number) => void;
  onChangeAppearance: (id: number) => void;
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
  onRename,
  onChangeAppearance,
  onGoToSeat,
  onCloseAgent,
}: CharacterContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);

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

  if (!character) return null;

  const isSub = character.isSubagent;
  const canOpenConversation = !isBrowserRuntime;
  // `isHeadless` is a visual cue and can be stale during restore/linking. The
  // host reports terminal availability from the real Terminal reference.
  const hasTerminal = character.terminalAvailable ?? !character.isHeadless;
  const canFocusTerminal = hasTerminal;
  const canOpenInEditorTab = !isBrowserRuntime && hasTerminal;
  const canOpenSummary = !isBrowserRuntime;
  const canOpenTranscript = !isBrowserRuntime;
  const canRename = !isSub;
  const canChangeAppearance = !isSub;
  const canGoToSeat = !isSub && !!character.seatId;
  const canClose = !isSub;

  // Docked to the right edge of the screen, vertically centered -- always in
  // the same fixed spot regardless of where the character was clicked.
  const top = Math.max(
    CONTEXT_MENU_EDGE_MARGIN_PX,
    (window.innerHeight - CONTEXT_MENU_ESTIMATED_HEIGHT_PX) / 2,
  );

  return (
    <div
      ref={menuRef}
      className="fixed pixel-panel p-4 min-w-160"
      style={{ right: CONTEXT_MENU_EDGE_MARGIN_PX, top, zIndex: CONTEXT_MENU_Z_INDEX }}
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
      {canOpenInEditorTab && (
        <DropdownItem
          onClick={() => {
            onOpenInEditorTab(character.id);
            onClose();
          }}
        >
          Open terminal in tab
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
      {canRename && (
        <DropdownItem
          onClick={() => {
            onRename(character.id);
            onClose();
          }}
        >
          Rename
        </DropdownItem>
      )}
      {canChangeAppearance && (
        <DropdownItem
          onClick={() => {
            onChangeAppearance(character.id);
            onClose();
          }}
        >
          Change appearance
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
    </div>
  );
}
