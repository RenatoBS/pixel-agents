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
 *   - openai.chatgpt        — editor tab in Cursor (secondary sidebar is Agent)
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
    // Kept for documentation / non-Cursor VS Code. Cursor uses tryRevealCodexUi
    // so these are not consulted there.
    revealCommands: [
      'chatgpt.sidebarSecondaryView.focus',
      'workbench.view.extension.codexSecondaryViewContainer',
      'chatgpt.sidebarView.focus',
      'workbench.view.extension.codexViewContainer',
      'chatgpt.openSidebar',
      'chatgpt.newCodexPanel',
    ],
    newCommands: [],
  },
  cursor: {
    revealCommands: [
      'composer.focusComposer',
      'composer.openComposer',
      'composer.openAsPane',
      'aichat.newchataction',
      'workbench.action.chat.open',
    ],
    // A new Composer is a different conversation than the cursor-agent session
    // Pixel Agents is tracking. Never create one as a stand-in.
    newCommands: [],
  },
};

export type CompanionConversationMode = 'new' | 'focus';

type CompanionCommand = [string, ...unknown[]];

function isCursorIde(): boolean {
  return vscode.env.appName === 'Cursor';
}

async function tryFirstCommand(commands: CompanionCommand[]): Promise<boolean> {
  for (const [command, ...args] of commands) {
    try {
      await vscode.commands.executeCommand(command, ...args);
      return true;
    } catch (err) {
      console.warn(`[Pixel Agents] Companion command failed (${command}):`, err);
    }
  }
  return false;
}

async function tryFirstNamedCommand(commands: string[]): Promise<boolean> {
  return tryFirstCommand(commands.map((command) => [command]));
}

/** Run a companion command for one specific conversation, rather than merely
 * revealing whichever conversation its UI happened to show last. */
async function tryOpenExactConversation(providerId: string, sessionId: string): Promise<boolean> {
  switch (providerId) {
    case 'claude':
      // Claude Code's editor command accepts the Claude session id as its
      // first argument and reveals the existing tab when it is already open.
      return tryFirstCommand([['claude-vscode.editor.open', sessionId]]);
    case 'cursor': {
      // cursor-agent session ids are not Composer ids. canvas.openAgentByConversationId
      // still "succeeds" by opening a phantom background composer, which would
      // skip the Agent pane and look like Open extension did nothing (or dump
      // the user back to the CLI terminal). Only deep-link when this id is a
      // real local composer.
      let handle: unknown;
      try {
        handle = await vscode.commands.executeCommand('composer.getComposerHandleById', sessionId);
      } catch (err) {
        console.warn(
          '[Pixel Agents] Companion command failed (composer.getComposerHandleById):',
          err,
        );
        return false;
      }
      if (!handle) return false;
      return tryFirstCommand([
        ['canvas.openAgentByConversationId', sessionId],
        ['composer.openComposer', sessionId],
        ['composer.openComposerFromNotification', { composerId: sessionId }],
        ['glass.openAgentById', sessionId],
      ]);
    }
    case 'codex': {
      // Codex's custom editor matches openai-codex://route/local/<conversationId>.
      // Uri.parse is the portable form; Uri.file().with() is what the Codex
      // extension itself uses when it opens a tab.
      const parsed = vscode.Uri.parse(`openai-codex://route/local/${sessionId}`);
      const fromFile = vscode.Uri.file(`/local/${sessionId}`).with({
        scheme: 'openai-codex',
        authority: 'route',
      });
      return tryFirstCommand([
        [
          'vscode.openWith',
          parsed,
          'chatgpt.conversationEditor',
          { preview: false, preserveFocus: false },
        ],
        [
          'vscode.openWith',
          fromFile,
          'chatgpt.conversationEditor',
          { preview: false, preserveFocus: false },
        ],
        ['vscode.open', parsed],
        ['vscode.open', fromFile],
      ]);
    }
    default:
      return false;
  }
}

/**
 * Show the Codex extension UI. In Cursor the secondary/auxiliary sidebar is
 * the Agent pane, and chatgpt.openSidebar swallows failures after targeting
 * that missing Codex view — so a "successful" command shows nothing. Open the
 * conversation editor tab instead.
 */
async function tryRevealCodexUi(): Promise<boolean> {
  if (isCursorIde()) {
    return tryFirstNamedCommand([
      'chatgpt.newCodexPanel',
      'chatgpt.openSidebar',
      'chatgpt.sidebarView.focus',
      'workbench.view.extension.codexViewContainer',
    ]);
  }
  try {
    await vscode.commands.executeCommand('workbench.action.focusAuxiliaryBar');
  } catch (err) {
    console.warn('[Pixel Agents] Could not focus auxiliary bar:', err);
  }
  return tryFirstNamedCommand([
    'chatgpt.sidebarSecondaryView.focus',
    'workbench.view.extension.codexSecondaryViewContainer',
    'chatgpt.sidebarView.focus',
    'workbench.view.extension.codexViewContainer',
    'chatgpt.openSidebar',
    'chatgpt.newCodexPanel',
  ]);
}

/** Open or focus the companion conversation UI. Returns true if a command ran.
 *  Never throws, so launch can still reveal the terminal when nothing opened. */
export async function tryOpenCompanionConversation(
  providerId: string,
  mode: CompanionConversationMode = 'new',
  sessionId?: string,
): Promise<boolean> {
  const companion = COMPANION_SURFACES[providerId];
  if (!companion) return false;
  // A pending id belongs to the CLI process Pixel Agents just launched, but it
  // cannot identify that conversation yet. Revealing a generic Codex/Cursor UI
  // here can create or select a different conversation; its first response is
  // then correctly discovered as a second session. Keep the user in the tracked
  // terminal until SessionStart resolves the real id, after which focus mode can
  // open the exact companion conversation.
  if (mode === 'focus' && sessionId?.startsWith('pending-')) return false;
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

  // A tracked Codex Agent must open its exact conversation or stay in its
  // terminal. Falling through to a generic Codex UI can create/select an
  // unrelated conversation whose first reply is then discovered as a second
  // Agent. Other providers retain their existing reveal fallback behavior.
  if (mode === 'focus' && sessionId) {
    if (await tryOpenExactConversation(providerId, sessionId)) return true;
    if (providerId === 'codex') return false;
  }

  const revealed =
    providerId === 'codex'
      ? await tryRevealCodexUi()
      : await tryFirstNamedCommand(companion.revealCommands);
  if (mode !== 'new' || companion.newCommands.length === 0) {
    return revealed;
  }
  const created = await tryFirstNamedCommand(companion.newCommands);
  return revealed || created;
}
