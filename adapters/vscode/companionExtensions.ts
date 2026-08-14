import * as vscode from 'vscode';

/**
 * Best-effort UI convenience: when the user launches an agent, also reveal
 * that CLI's own native chat panel if its companion VS Code extension is
 * installed -- purely cosmetic. Pixel Agents still launches and tracks the
 * CLI in its own integrated terminal exactly as before; tracking depends on
 * the CLI's own hooks/transcripts (see CONTEXT.md / core/src/provider.ts),
 * which these companion panels don't expose, so this never replaces the
 * terminal-based launch and is never allowed to affect it.
 *
 * Command IDs below were read directly off each extension's installed
 * package.json (contributes.commands), not guessed:
 *   - anthropic.claude-code ("Claude Code for VS Code")
 *   - openai.chatgpt        ("Codex -- OpenAI's coding agent")
 *
 * Cursor has no entry: Cursor is its own IDE (a VS Code fork), not an
 * extension installable into VS Code, so there is no companion panel to
 * focus from here.
 */
const COMPANION_EXTENSIONS: Record<string, { extensionId: string; command: string }> = {
  claude: { extensionId: 'anthropic.claude-code', command: 'claude-vscode.newConversation' },
  codex: { extensionId: 'openai.chatgpt', command: 'chatgpt.newCodexPanel' },
};

/** If the companion extension for `providerId` is installed, open a fresh
 *  conversation in its panel. Never throws: a missing extension, a renamed
 *  command, or any other failure is swallowed and logged so it can never
 *  break the terminal-based launch that already succeeded by the time this
 *  runs. */
export async function tryOpenCompanionConversation(providerId: string): Promise<void> {
  const companion = COMPANION_EXTENSIONS[providerId];
  if (!companion) return;
  if (!vscode.extensions.getExtension(companion.extensionId)) return;
  try {
    await vscode.commands.executeCommand(companion.command);
  } catch (err) {
    console.warn(`[Pixel Agents] Could not open ${companion.extensionId} panel:`, err);
  }
}
