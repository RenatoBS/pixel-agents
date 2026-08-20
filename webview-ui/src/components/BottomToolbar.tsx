import { useEffect, useRef, useState } from 'react';

import { LAUNCH_PROVIDERS, type LaunchProviderId } from '../constants.js';
import type { WorkspaceFolder } from '../hooks/useExtensionMessages.js';
import { isBrowserRuntime } from '../runtime.js';
import { transport } from '../transport/index.js';
import { type AgentSetupValues,LaunchAgentModal } from './LaunchAgentModal.js';
import { Button } from './ui/Button.js';
import { Dropdown, DropdownItem } from './ui/Dropdown.js';

interface BottomToolbarProps {
  isEditMode: boolean;
  onToggleEditMode: () => void;
  isSettingsOpen: boolean;
  onToggleSettings: () => void;
  isUsageOpen: boolean;
  onToggleUsage: () => void;
  workspaceFolders: WorkspaceFolder[];
}

type ProviderChoice = LaunchProviderId;

interface LaunchOptions {
  providerId: ProviderChoice;
  label?: string;
  palette?: number;
  hueShift?: number;
}

export function BottomToolbar({
  isEditMode,
  onToggleEditMode,
  isSettingsOpen,
  onToggleSettings,
  isUsageOpen,
  onToggleUsage,
  workspaceFolders,
}: BottomToolbarProps) {
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [isFolderPickerOpen, setIsFolderPickerOpen] = useState(false);
  const [isNamePromptOpen, setIsNamePromptOpen] = useState(false);
  const [launchProvider, setLaunchProvider] = useState<LaunchProviderId>('claude');
  const menuRef = useRef<HTMLDivElement>(null);
  // Remembers the provider choice made in the menu so the name prompt / folder
  // picker can finish the launch.
  const pendingLaunchRef = useRef<LaunchOptions>({ providerId: 'claude' });

  // Close the menu / folder picker on outside click
  useEffect(() => {
    if (!isMenuOpen && !isFolderPickerOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setIsMenuOpen(false);
        setIsFolderPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [isMenuOpen, isFolderPickerOpen]);

  const hasMultipleFolders = workspaceFolders.length > 1;

  const sendLaunch = (opts: LaunchOptions, folderPath?: string): void => {
    transport.send({
      type: 'launchAgent',
      providerId: opts.providerId,
      folderPath,
      label: opts.label,
      palette: opts.palette,
      hueShift: opts.hueShift,
    });
  };

  const beginLaunch = (providerId: ProviderChoice): void => {
    pendingLaunchRef.current = { providerId };
    setLaunchProvider(providerId);
    setIsMenuOpen(false);
    setIsFolderPickerOpen(false);
    setIsNamePromptOpen(true);
  };

  const finishLaunch = (values: AgentSetupValues): void => {
    setIsNamePromptOpen(false);
    const opts: LaunchOptions = {
      ...pendingLaunchRef.current,
      label: values.label,
      providerId: values.providerId ?? pendingLaunchRef.current.providerId,
      palette: values.palette,
      hueShift: values.hueShift,
    };
    pendingLaunchRef.current = opts;
    if (hasMultipleFolders) {
      setIsFolderPickerOpen(true);
    } else {
      sendLaunch(opts);
    }
  };

  const handleFolderSelect = (folder: WorkspaceFolder) => {
    setIsFolderPickerOpen(false);
    sendLaunch(pendingLaunchRef.current, folder.path);
  };

  const handleToggleEditMode = () => {
    setIsMenuOpen(false);
    onToggleEditMode();
  };

  const handleToggleUsage = () => {
    setIsMenuOpen(false);
    onToggleUsage();
  };

  const handleToggleSettings = () => {
    setIsMenuOpen(false);
    onToggleSettings();
  };

  return (
    <>
      <div className="absolute bottom-10 left-10 z-20" ref={menuRef}>
        <div className="relative">
          <Button
            variant="accent"
            onClick={() => setIsMenuOpen((open) => !open)}
            className={isMenuOpen ? 'bg-accent-bright' : 'bg-accent hover:bg-accent-bright'}
          >
            Menu
          </Button>
          <Dropdown isOpen={isMenuOpen} className="min-w-160">
            {/* Hide launch options in standalone browser mode (no terminal to interact with) */}
            {!isBrowserRuntime && (
              <>
                {LAUNCH_PROVIDERS.map((provider) => (
                  <DropdownItem key={provider.id} onClick={() => beginLaunch(provider.id)}>
                    + {provider.label}
                  </DropdownItem>
                ))}
                <div className="border-t-2 border-border my-4" />
              </>
            )}
            <DropdownItem onClick={handleToggleEditMode} className={isEditMode ? 'bg-active-bg' : ''}>
              Layout
            </DropdownItem>
            <DropdownItem onClick={handleToggleUsage} className={isUsageOpen ? 'bg-active-bg' : ''}>
              Usage
            </DropdownItem>
            <DropdownItem
              onClick={handleToggleSettings}
              className={isSettingsOpen ? 'bg-active-bg' : ''}
            >
              Settings
            </DropdownItem>
          </Dropdown>
          <Dropdown isOpen={isFolderPickerOpen} className="min-w-128">
            {workspaceFolders.map((folder) => (
              <DropdownItem
                key={folder.path}
                onClick={() => handleFolderSelect(folder)}
                className="text-base"
              >
                {folder.name}
              </DropdownItem>
            ))}
          </Dropdown>
        </div>
      </div>
      <LaunchAgentModal
        isOpen={isNamePromptOpen}
        onClose={() => setIsNamePromptOpen(false)}
        onSubmit={finishLaunch}
        showProvider
        initialProvider={launchProvider}
      />
    </>
  );
}
