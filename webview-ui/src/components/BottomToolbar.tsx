import { useEffect, useRef, useState } from 'react';

import type { WorkspaceFolder } from '../hooks/useExtensionMessages.js';
import { isBrowserRuntime } from '../runtime.js';
import { transport } from '../transport/index.js';
import { Button } from './ui/Button.js';
import { Dropdown, DropdownItem } from './ui/Dropdown.js';

interface BottomToolbarProps {
  isEditMode: boolean;
  onOpenClaude: () => void;
  onToggleEditMode: () => void;
  isSettingsOpen: boolean;
  onToggleSettings: () => void;
  isUsageOpen: boolean;
  onToggleUsage: () => void;
  workspaceFolders: WorkspaceFolder[];
}

type ProviderChoice = 'claude' | 'cursor' | 'codex';

interface LaunchOptions {
  providerId: ProviderChoice;
  bypassPermissions: boolean;
}

export function BottomToolbar({
  isEditMode,
  onOpenClaude,
  onToggleEditMode,
  isSettingsOpen,
  onToggleSettings,
  isUsageOpen,
  onToggleUsage,
  workspaceFolders,
}: BottomToolbarProps) {
  const [isFolderPickerOpen, setIsFolderPickerOpen] = useState(false);
  const [isProviderMenuOpen, setIsProviderMenuOpen] = useState(false);
  const folderPickerRef = useRef<HTMLDivElement>(null);
  // Remembers the provider+bypass choice made in the hover menu (or the plain
  // Claude default from a primary click) so the folder picker can finish the launch.
  const pendingLaunchRef = useRef<LaunchOptions>({ providerId: 'claude', bypassPermissions: false });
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
      bypassPermissions: opts.bypassPermissions,
      folderPath,
    });
  };

  const handleAgentClick = () => {
    setIsProviderMenuOpen(false);
    pendingLaunchRef.current = { providerId: 'claude', bypassPermissions: false };
    if (hasMultipleFolders) {
      setIsFolderPickerOpen((v) => !v);
    } else {
      onOpenClaude();
    }
  };

  const handleAgentHover = () => {
    if (!isFolderPickerOpen) {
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

  /** Pick a provider (+ bypass mode) from the hover menu. Claude's plain click path
   *  stays on handleAgentClick/onOpenClaude for the fast, no-menu-interaction default. */
  const handleProviderSelect = (providerId: ProviderChoice, bypassPermissions: boolean) => {
    setIsProviderMenuOpen(false);
    if (hasMultipleFolders) {
      pendingLaunchRef.current = { providerId, bypassPermissions };
      setIsFolderPickerOpen(true);
    } else {
      sendLaunch({ providerId, bypassPermissions });
    }
  };

  return (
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
              isFolderPickerOpen || isProviderMenuOpen
                ? 'bg-accent-bright'
                : 'bg-accent hover:bg-accent-bright'
            }
          >
            + Agent
          </Button>
          <Dropdown isOpen={isProviderMenuOpen} className="min-w-160">
            <DropdownItem onClick={() => handleProviderSelect('claude', false)}>
              Claude Code
            </DropdownItem>
            <DropdownItem onClick={() => handleProviderSelect('claude', true)}>
              Claude Code <span className="text-2xs text-warning">(skip permissions ⚠)</span>
            </DropdownItem>
            <DropdownItem onClick={() => handleProviderSelect('cursor', false)}>
              Cursor Agent
            </DropdownItem>
            <DropdownItem onClick={() => handleProviderSelect('cursor', true)}>
              Cursor Agent <span className="text-2xs text-warning">(force ⚠)</span>
            </DropdownItem>
            <DropdownItem onClick={() => handleProviderSelect('codex', false)}>Codex</DropdownItem>
            <DropdownItem onClick={() => handleProviderSelect('codex', true)}>
              Codex <span className="text-2xs text-warning">(bypass ⚠)</span>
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
  );
}
