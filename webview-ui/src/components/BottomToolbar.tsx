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
  isCharactersOpen: boolean;
  onToggleCharacters: () => void;
  isDiscoveredSessionsOpen: boolean;
  onToggleDiscoveredSessions: () => void;
  pendingCandidateCount: number;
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
  isCharactersOpen,
  onToggleCharacters,
  isDiscoveredSessionsOpen,
  onToggleDiscoveredSessions,
  pendingCandidateCount,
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

  const handleToggleCharacters = () => {
    setIsMenuOpen(false);
    onToggleCharacters();
  };

  const handleToggleDiscoveredSessions = () => {
    setIsMenuOpen(false);
    onToggleDiscoveredSessions();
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
            {pendingCandidateCount > 0 && (
              <span
                className="absolute -top-6 -right-6 min-w-14 h-14 px-2 flex items-center justify-center rounded-none border-2 border-border bg-warning text-2xs text-white leading-none"
                title={`${pendingCandidateCount} session${pendingCandidateCount === 1 ? '' : 's'} awaiting confirmation`}
              >
                {pendingCandidateCount}
              </span>
            )}
          </Button>
          <Dropdown isOpen={isMenuOpen} className="min-w-160">
            {/* Hide launch options in standalone browser mode (no terminal to interact with) */}
            {!isBrowserRuntime && (
              <>
                <DropdownItem onClick={() => beginLaunch(LAUNCH_PROVIDERS[0].id)}>
                  + Agent
                </DropdownItem>
                <div className="border-t-2 border-border my-4" />
              </>
            )}
            <DropdownItem onClick={handleToggleEditMode} className={isEditMode ? 'bg-active-bg' : ''}>
              Layout
            </DropdownItem>
            <DropdownItem
              onClick={handleToggleCharacters}
              className={isCharactersOpen ? 'bg-active-bg' : ''}
            >
              Characters
            </DropdownItem>
            <DropdownItem
              onClick={handleToggleDiscoveredSessions}
              className={isDiscoveredSessionsOpen ? 'bg-active-bg' : ''}
            >
              <span className="flex items-center justify-between gap-8">
                Discovered Sessions
                {pendingCandidateCount > 0 && (
                  <span className="text-2xs text-white bg-warning rounded-none px-4 leading-tight">
                    {pendingCandidateCount}
                  </span>
                )}
              </span>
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
