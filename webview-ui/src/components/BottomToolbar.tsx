import { useEffect, useRef, useState } from 'react';

import type { LaunchProviderId } from '../constants.js';
import type { WorkspaceFolder } from '../hooks/useExtensionMessages.js';
import { isBrowserRuntime } from '../runtime.js';
import { transport } from '../transport/index.js';
import { LaunchAgentModal } from './LaunchAgentModal.js';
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
  const [isFolderPickerOpen, setIsFolderPickerOpen] = useState(false);
  const [isProviderMenuOpen, setIsProviderMenuOpen] = useState(false);
  const [isNamePromptOpen, setIsNamePromptOpen] = useState(false);
  const [launchProvider, setLaunchProvider] = useState<LaunchProviderId>('claude');
  const folderPickerRef = useRef<HTMLDivElement>(null);
  // Remembers the provider choice made in the hover menu (or the plain Claude
  // default from a primary click) so the name prompt / folder picker can
  // finish the launch.
  const pendingLaunchRef = useRef<LaunchOptions>({ providerId: 'claude' });
  // Close folder picker / provider menu on outside click
  useEffect(() => {
    if (!isFolderPickerOpen && !isProviderMenuOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (folderPickerRef.current && !folderPickerRef.current.contains(e.target as Node)) {
        setIsFolderPickerOpen(false);
        setIsProviderMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [isFolderPickerOpen, isProviderMenuOpen]);

  const hasMultipleFolders = workspaceFolders.length > 1;

  const sendLaunch = (opts: LaunchOptions, folderPath?: string): void => {
    transport.send({
      type: 'launchAgent',
      providerId: opts.providerId,
      folderPath,
      label: opts.label,
    });
  };

  const beginLaunch = (providerId: ProviderChoice): void => {
    pendingLaunchRef.current = { providerId };
    setLaunchProvider(providerId);
    setIsProviderMenuOpen(false);
    setIsFolderPickerOpen(false);
    setIsNamePromptOpen(true);
  };

  const finishLaunch = (label?: string, providerId?: LaunchProviderId): void => {
    setIsNamePromptOpen(false);
    const opts: LaunchOptions = {
      ...pendingLaunchRef.current,
      label,
      providerId: providerId ?? pendingLaunchRef.current.providerId,
    };
    pendingLaunchRef.current = opts;
    if (hasMultipleFolders) {
      setIsFolderPickerOpen(true);
    } else {
      sendLaunch(opts);
    }
  };

  const handleAgentClick = () => {
    beginLaunch('claude');
  };

  const handleAgentHover = () => {
    if (!isFolderPickerOpen && !isNamePromptOpen) {
      setIsProviderMenuOpen(true);
    }
  };

  const handleAgentLeave = () => {
    if (!isFolderPickerOpen) {
      setIsProviderMenuOpen(false);
    }
  };

  const handleFolderSelect = (folder: WorkspaceFolder) => {
    setIsFolderPickerOpen(false);
    sendLaunch(pendingLaunchRef.current, folder.path);
  };

  /** Pick a provider from the hover menu. Claude's plain click path stays on
   *  handleAgentClick for the fast, no-menu-interaction default. */
  const handleProviderSelect = (providerId: ProviderChoice) => {
    beginLaunch(providerId);
  };

  return (
    <>
      <div className="absolute bottom-10 left-10 z-20 flex items-center gap-4 pixel-panel p-4">
        {/* Hide + Agent in standalone browser mode (no terminal to interact with) */}
        {!isBrowserRuntime && (
          <div
            ref={folderPickerRef}
            className="relative"
            onMouseEnter={handleAgentHover}
            onMouseLeave={handleAgentLeave}
          >
            <Button
              variant="accent"
              onClick={handleAgentClick}
              className={
                isFolderPickerOpen || isProviderMenuOpen || isNamePromptOpen
                  ? 'bg-accent-bright'
                  : 'bg-accent hover:bg-accent-bright'
              }
            >
              + Agent
            </Button>
            <Dropdown isOpen={isProviderMenuOpen} className="min-w-160">
              <DropdownItem onClick={() => handleProviderSelect('claude')}>
                Claude Code
              </DropdownItem>
              <DropdownItem onClick={() => handleProviderSelect('cursor')}>
                Cursor Agent
              </DropdownItem>
              <DropdownItem onClick={() => handleProviderSelect('codex')}>Codex</DropdownItem>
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
        )}
        <Button
          variant={isEditMode ? 'active' : 'default'}
          onClick={onToggleEditMode}
          title="Edit office layout"
        >
          Layout
        </Button>
        <Button
          variant={isUsageOpen ? 'active' : 'default'}
          onClick={onToggleUsage}
          title="View context usage across Claude, Cursor, and Codex agents"
        >
          Usage
        </Button>
        <Button
          variant={isSettingsOpen ? 'active' : 'default'}
          onClick={onToggleSettings}
          title="Settings"
        >
          Settings
        </Button>
      </div>
      <LaunchAgentModal
        isOpen={isNamePromptOpen}
        onClose={() => setIsNamePromptOpen(false)}
        onLaunch={finishLaunch}
        showProvider
        initialProvider={launchProvider}
      />
    </>
  );
}
