import * as vscode from 'vscode';

/**
 * Companion conversation UIs for each CLI. Pixel Agents still launches the
 * CLI in a hidden integrated terminal (that's what the character tracks);
 * these commands only reveal the native chat surface so the user isn't
 * dumped into the terminal panel.
 *
 * Run at most one reveal command, then optionally one "new chat" command.
 * Running every fallback used to open the sidebar AND extra editor tabs.
 *
 * Command IDs come from each product's package.json / command palette:
 *   - anthropic.claude-code — sidebar, not editor.open / primaryEditor.open
 *   - openai.chatgpt        — sidebar, not newCodexPanel (that's an editor tab)
 *   - Cursor                — built-in composer pane (no installable extension)
 */
interface CompanionSurface {
  /** VS Code extension that must be installed. Omit for IDE-built-in commands. */
  extensionId?: string;
  /** Show the existing conversation UI. First success wins. */
  revealCommands: string[];
  /** Start a fresh chat in that UI (launch only). First success wins. */
  newCommands: string[];
}

const COMPANION_SURFACES: Record<string, CompanionSurface> = {
  claude: {
    extensionId: 'anthropic.claude-code',
    // Sidebar only. editor.open / primaryEditor.open / newConversation all
    // spawn extra Claude editor tabs on top of the extension panel.
    revealCommands: ['claude-vscode.sidebar.open'],
    newCommands: [],
  },
  codex: {
    extensionId: 'openai.chatgpt',
    // Codex lives in the secondary/auxiliary sidebar when the IDE supports it
    // (Cursor, VS Code ≥ 1.106). chatgpt.openSidebar picks the activity-bar
    // container from vscode.version and swallows failures, so in Cursor it
    // "succeeds" without showing anything. Target the real view ids instead.
    revealCommands: [
      'chatgpt.sidebarSecondaryView.focus',
      'workbench.view.extension.codexSecondaryViewContainer',
      'chatgpt.sidebarView.focus',
      'workbench.view.extension.codexViewContainer',
    ],
    newCommands: [],
  },
  cursor: {
    revealCommands: ['composer.focusComposer', 'composer.openComposer', 'composer.openAsPane'],
    newCommands: ['composer.createNew', 'composer.createComposer'],
  },
};

export type CompanionConversationMode = 'new' | 'focus';

async function tryFirstCommand(commands: string[]): Promise<boolean> {
  for (const command of commands) {
    try {
      await vscode.commands.executeCommand(command);
      return true;
    } catch (err) {
      console.warn(`[Pixel Agents] Companion command failed (${command}):`, err);
    }
  }
  return false;
}

/** Codex in Cursor is hosted in the auxiliary bar. Open that bar first, then
 *  focus the Codex view — otherwise a lone .focus can succeed on a hidden
 *  container and look like a no-op. */
async function tryRevealCodexSidebar(): Promise<boolean> {
  try {
    await vscode.commands.executeCommand('workbench.action.focusAuxiliaryBar');
  } catch (err) {
    console.warn('[Pixel Agents] Could not focus auxiliary bar:', err);
  }
  return tryFirstCommand([
    'chatgpt.sidebarSecondaryView.focus',
    'workbench.view.extension.codexSecondaryViewContainer',
    'chatgpt.sidebarView.focus',
    'workbench.view.extension.codexViewContainer',
  ]);
}

/** Open or focus the companion conversation UI. Returns true if a command ran.
 *  Never throws, so launch can still reveal the terminal when nothing opened. */
export async function tryOpenCompanionConversation(
  providerId: string,
  mode: CompanionConversationMode = 'new',
): Promise<boolean> {
  const companion = COMPANION_SURFACES[providerId];
  if (!companion) return false;
  if (companion.extensionId) {
    const ext = vscode.extensions.getExtension(companion.extensionId);
    if (!ext) return false;
    try {
      if (!ext.isActive) {
        await ext.activate();
      }
    } catch (err) {
      console.warn(`[Pixel Agents] Could not activate ${companion.extensionId}:`, err);
      return false;
    }
  }

  const revealed =
    providerId === 'codex'
      ? await tryRevealCodexSidebar()
      : await tryFirstCommand(companion.revealCommands);
  if (mode !== 'new' || companion.newCommands.length === 0) {
    return revealed;
  }
  const created = await tryFirstCommand(companion.newCommands);
  return revealed || created;
}
