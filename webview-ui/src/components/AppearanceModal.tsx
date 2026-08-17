import type { CSSProperties } from 'react';
import { useEffect, useRef, useState } from 'react';

import { getCachedSprite } from '../office/sprites/spriteCache.js';
import { getCharacterSprites, getLoadedCharacterCount } from '../office/sprites/spriteData.js';
import { Direction } from '../office/types.js';
import { Modal } from './ui/Modal.js';

/** Character frames are 16x32 sprite pixels; zoomed up for a legible swatch. */
const SWATCH_ZOOM = 3;
const SPRITE_W = 16;
const SPRITE_H = 32;

function PaletteSwatch({
  paletteIndex,
  hueShift,
  selected,
  onClick,
}: {
  paletteIndex: number;
  hueShift: number;
  selected: boolean;
  onClick: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    // Sitting/typing pose reads best as a small portrait — same frame used
    // while a character is seated at its desk.
    const sprite = getCharacterSprites(paletteIndex, hueShift).typing[Direction.DOWN][0];
    el.replaceChildren(getCachedSprite(sprite, SWATCH_ZOOM));
  }, [paletteIndex, hueShift]);

  return (
    <button
      type="button"
      onClick={onClick}
      title={`Skin ${paletteIndex + 1}`}
      className="p-4 bg-bg-dark border-2 cursor-pointer shrink-0"
      style={{ borderColor: selected ? 'var(--color-accent-bright)' : 'var(--color-border)' }}
      data-testid="appearance-swatch"
      data-palette={paletteIndex}
    >
      <div
        ref={containerRef}
        style={{ width: SPRITE_W * SWATCH_ZOOM, height: SPRITE_H * SWATCH_ZOOM }}
      />
    </button>
  );
}

interface AppearanceModalProps {
  isOpen: boolean;
  agentId: number | null;
  initialPalette: number;
  initialHueShift: number;
  onClose: () => void;
  /** Fired continuously while dragging the hue slider — cheap local/canvas
   *  update only, no persistence. */
  onPreview: (id: number, palette: number, hueShift: number) => void;
  /** Fired on a discrete choice (swatch click, end of a hue drag) — persists. */
  onCommit: (id: number, palette: number, hueShift: number) => void;
}

export function AppearanceModal({
  isOpen,
  agentId,
  initialPalette,
  initialHueShift,
  onClose,
  onPreview,
  onCommit,
}: AppearanceModalProps) {
  const [palette, setPalette] = useState(initialPalette);
  const [hueShift, setHueShift] = useState(initialHueShift);

  // Re-seed local state whenever the modal opens (possibly for a different agent).
  useEffect(() => {
    if (!isOpen) return;
    setPalette(initialPalette);
    setHueShift(initialHueShift);
  }, [isOpen, agentId, initialPalette, initialHueShift]);

  if (!isOpen || agentId === null) return null;

  const paletteCount = getLoadedCharacterCount();
  const huePct = (hueShift / 360) * 100;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Change appearance"
      className="w-sm max-w-[90vw]"
    >
      <div className="flex flex-col gap-10 px-10 pb-8">
        <div className="flex flex-wrap gap-6 justify-center">
          {Array.from({ length: paletteCount }, (_, i) => (
            <PaletteSwatch
              key={i}
              paletteIndex={i}
              hueShift={hueShift}
              selected={palette === i}
              onClick={() => {
                setPalette(i);
                onCommit(agentId, i, hueShift);
              }}
            />
          ))}
        </div>
        <div className="flex items-center gap-8">
          <span className="text-sm text-text-muted w-64 shrink-0">Hue</span>
          <input
            type="range"
            min={0}
            max={360}
            value={hueShift}
            onChange={(e) => {
              const v = Number(e.target.value);
              setHueShift(v);
              onPreview(agentId, palette, v);
            }}
            onMouseUp={() => onCommit(agentId, palette, hueShift)}
            onTouchEnd={() => onCommit(agentId, palette, hueShift)}
            onKeyUp={() => onCommit(agentId, palette, hueShift)}
            className="pixel-range flex-1 min-w-0"
            style={{ '--range-fill': `${huePct}%` } as CSSProperties}
            data-testid="appearance-hue-slider"
          />
          <span className="text-sm text-text w-44 text-right shrink-0 tabular-nums">
            {hueShift}
          </span>
        </div>
      </div>
    </Modal>
  );
}
