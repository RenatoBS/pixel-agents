import type { CSSProperties, FormEvent } from 'react';
import { useEffect, useRef, useState } from 'react';

import {
  AGENT_LABEL_MAX_LENGTH,
  LAUNCH_PROVIDERS,
  type LaunchProviderId,
  providerLabelColor,
} from '../constants.js';
import { getCachedSprite } from '../office/sprites/spriteCache.js';
import { getCharacterSprites, getLoadedCharacterCount } from '../office/sprites/spriteData.js';
import { Direction } from '../office/types.js';
import { Button } from './ui/Button.js';
import { Modal } from './ui/Modal.js';

const SWATCH_ZOOM = 3;
const SPRITE_W = 16;
const SPRITE_H = 32;

export interface AgentSetupValues {
  label?: string;
  providerId: LaunchProviderId;
  palette: number;
  hueShift: number;
}

interface LaunchAgentModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (values: AgentSetupValues) => void;
  title?: string;
  submitLabel?: string;
  hint?: string;
  initialValue?: string;
  showProvider?: boolean;
  initialProvider?: LaunchProviderId;
  initialPalette?: number;
  initialHueShift?: number;
}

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
    const sprite = getCharacterSprites(paletteIndex, hueShift).typing[Direction.DOWN][0];
    el.replaceChildren(getCachedSprite(sprite, SWATCH_ZOOM));
  }, [paletteIndex, hueShift]);

  return (
    <button
      type="button"
      onClick={onClick}
      title={`Skin ${paletteIndex + 1}`}
      className="p-4 bg-bg-dark border-2 cursor-pointer shrink-0"
      style={{
        borderColor: selected ? 'var(--color-accent-bright)' : 'var(--color-border)',
      }}
      data-testid="agent-settings-swatch"
      data-palette={paletteIndex}
    >
      <div
        ref={containerRef}
        style={{ width: SPRITE_W * SWATCH_ZOOM, height: SPRITE_H * SWATCH_ZOOM }}
      />
    </button>
  );
}

export function LaunchAgentModal({
  isOpen,
  onClose,
  onSubmit,
  title = 'New agent',
  submitLabel = 'Launch',
  hint = 'Shown above the character. Leave blank to skip.',
  initialValue = '',
  showProvider = false,
  initialProvider = 'claude',
  initialPalette = 0,
  initialHueShift = 0,
}: LaunchAgentModalProps) {
  const [draft, setDraft] = useState('');
  const [providerId, setProviderId] = useState<LaunchProviderId>(initialProvider);
  const [palette, setPalette] = useState(initialPalette);
  const [hueShift, setHueShift] = useState(initialHueShift);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    setDraft(initialValue);
    setProviderId(initialProvider);
    setPalette(initialPalette);
    setHueShift(initialHueShift);
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [isOpen, initialValue, initialProvider, initialPalette, initialHueShift]);

  const handleSubmit = (e: FormEvent): void => {
    e.preventDefault();
    const label = draft.trim().slice(0, AGENT_LABEL_MAX_LENGTH);
    onSubmit({
      label: label || undefined,
      providerId,
      palette,
      hueShift,
    });
  };

  const paletteCount = getLoadedCharacterCount();
  const huePct = (hueShift / 360) * 100;

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={title} className="w-md max-w-[92vw]">
      <form
        onSubmit={handleSubmit}
        className="flex flex-col gap-8 px-10 pb-8"
        data-testid="launch-agent-modal"
      >
        {showProvider && (
          <div className="flex flex-col gap-4" data-testid="launch-agent-provider">
            <p className="text-2xs text-text-muted">Which AI?</p>
            <div className="flex gap-4">
              {LAUNCH_PROVIDERS.map((provider) => {
                const selected = providerId === provider.id;
                const color = providerLabelColor(provider.id);
                return (
                  <button
                    key={provider.id}
                    type="button"
                    onClick={() => setProviderId(provider.id)}
                    className="flex-1 py-4 px-6 text-sm bg-btn-bg rounded-none cursor-pointer"
                    style={{
                      color,
                      borderWidth: 2,
                      borderStyle: 'solid',
                      borderColor: selected ? color : 'var(--pixel-border)',
                      fontWeight: selected ? 'bold' : undefined,
                    }}
                    data-testid={`launch-agent-provider-${provider.id}`}
                    aria-pressed={selected}
                  >
                    {provider.label}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="flex flex-col gap-4">
          <p className="text-2xs text-text-muted">Name</p>
          <input
            ref={inputRef}
            type="text"
            value={draft}
            maxLength={AGENT_LABEL_MAX_LENGTH}
            placeholder="Optional name"
            onChange={(e) => setDraft(e.target.value)}
            className="w-full text-sm py-4 px-6 bg-bg border-2 border-border rounded-none text-text"
            data-testid="launch-agent-name"
          />
          <p className="text-2xs text-text-muted -mt-2">{hint}</p>
        </div>

        <div className="flex flex-col gap-4">
          <p className="text-2xs text-text-muted">Appearance</p>
          <div className="flex flex-wrap gap-6 justify-center">
            {Array.from({ length: paletteCount }, (_, i) => (
              <PaletteSwatch
                key={i}
                paletteIndex={i}
                hueShift={hueShift}
                selected={palette === i}
                onClick={() => setPalette(i)}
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
              onChange={(e) => setHueShift(Number(e.target.value))}
              className="pixel-range flex-1 min-w-0"
              style={{ '--range-fill': `${huePct}%` } as CSSProperties}
              data-testid="agent-settings-hue-slider"
            />
            <span className="text-sm text-text w-44 text-right shrink-0 tabular-nums">
              {hueShift}
            </span>
          </div>
        </div>

        <div className="flex justify-end gap-4">
          <Button type="button" variant="default" size="md" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="accent" size="md">
            {submitLabel}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
