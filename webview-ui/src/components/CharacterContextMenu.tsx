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
  const canFocusTerminal = !character.isHeadless;
  const canOpenSummary = !isBrowserRuntime;
  const canRename = !isSub;
  const canChangeAppearance = !isSub;
  const canGoToSeat = !isSub && !!character.seatId;
  const canClose = !isSub;

  // Docked to the right edge of the screen instead of at the cursor -- vertical
  // position still follows the click, clamped so the panel never runs off the
  // top or bottom edge.
  const top = Math.min(
    Math.max(menu.y, CONTEXT_MENU_EDGE_MARGIN_PX),
    Math.max(CONTEXT_MENU_EDGE_MARGIN_PX, window.innerHeight - CONTEXT_MENU_ESTIMATED_HEIGHT_PX),
  );

  return (
    <div
      ref={menuRef}
      className="fixed pixel-panel p-4 min-w-160"
      style={{ right: CONTEXT_MENU_EDGE_MARGIN_PX, top, zIndex: CONTEXT_MENU_Z_INDEX }}
      data-testid="character-context-menu"
      data-agent-id={character.id}
    >
      {canOpenConversation && (
        <DropdownItem
          onClick={() => {
            onOpenConversation(character.id);
            onClose();
          }}
        >
          Open conversation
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
