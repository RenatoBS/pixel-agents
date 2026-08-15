import { type FormEvent, useEffect, useRef, useState } from 'react';

import {
  AGENT_LABEL_MAX_LENGTH,
  LAUNCH_PROVIDERS,
  type LaunchProviderId,
  providerLabelColor,
} from '../constants.js';
import { Button } from './ui/Button.js';
import { Modal } from './ui/Modal.js';

interface LaunchAgentModalProps {
  isOpen: boolean;
  onClose: () => void;
  onLaunch: (label?: string, providerId?: LaunchProviderId) => void;
  title?: string;
  submitLabel?: string;
  hint?: string;
  initialValue?: string;
  /** When true, the modal also asks which CLI to launch. Off for rename. */
  showProvider?: boolean;
  initialProvider?: LaunchProviderId;
}

export function LaunchAgentModal({
  isOpen,
  onClose,
  onLaunch,
  title = 'Name agent',
  submitLabel = 'Launch',
  hint = 'Shown above the character. Leave blank to skip.',
  initialValue = '',
  showProvider = false,
  initialProvider = 'claude',
}: LaunchAgentModalProps) {
  const [draft, setDraft] = useState('');
  const [providerId, setProviderId] = useState<LaunchProviderId>(initialProvider);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    setDraft(initialValue);
    setProviderId(initialProvider);
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [isOpen, initialValue, initialProvider]);

  const handleSubmit = (e: FormEvent): void => {
    e.preventDefault();
    const label = draft.trim().slice(0, AGENT_LABEL_MAX_LENGTH);
    onLaunch(label || undefined, showProvider ? providerId : undefined);
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={title} className="w-sm max-w-[90vw]">
      <form
        onSubmit={handleSubmit}
        className="flex flex-col gap-8 px-10 pb-6"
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
        <p className="text-2xs text-text-muted -mt-4">{hint}</p>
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
