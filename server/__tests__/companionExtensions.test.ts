import { beforeEach, describe, expect, it, vi } from 'vitest';

const { executeCommand, getExtension, uriFile, uriParse, vscodeEnv } = vi.hoisted(() => ({
  executeCommand: vi.fn(),
  getExtension: vi.fn(),
  uriFile: vi.fn((p: string) => ({
    path: p,
    with: (patch: Record<string, unknown>) => ({ path: p, ...patch }),
  })),
  uriParse: vi.fn((value: string) => {
    const url = new URL(value);
    return {
      scheme: url.protocol.replace(/:$/, ''),
      authority: url.host,
      path: url.pathname,
    };
  }),
  vscodeEnv: { appName: 'Visual Studio Code' },
}));

vi.mock('vscode', () => ({
  commands: { executeCommand },
  extensions: { getExtension },
  Uri: { file: uriFile, parse: uriParse },
  env: vscodeEnv,
}));

import { tryOpenCompanionConversation } from '../../adapters/vscode/companionExtensions.js';

describe('tryOpenCompanionConversation', () => {
  beforeEach(() => {
    executeCommand.mockReset().mockResolvedValue(undefined);
    getExtension.mockReset().mockReturnValue({ isActive: true });
    uriFile.mockClear();
    uriParse.mockClear();
    vscodeEnv.appName = 'Visual Studio Code';
  });

  it('opens the exact Claude conversation instead of revealing a generic UI', async () => {
    await expect(tryOpenCompanionConversation('claude', 'focus', 'session-123')).resolves.toBe(
      true,
    );

    expect(executeCommand).toHaveBeenCalledTimes(1);
    expect(executeCommand).toHaveBeenCalledWith('claude-vscode.editor.open', 'session-123');
  });

  it('reveals the Cursor Agent pane for a cursor-agent session id', async () => {
    await expect(tryOpenCompanionConversation('cursor', 'focus', 'session-123')).resolves.toBe(
      true,
    );

    expect(executeCommand).toHaveBeenCalledWith('composer.getComposerHandleById', 'session-123');
    expect(executeCommand).toHaveBeenCalledWith('composer.focusComposer');
    expect(executeCommand).not.toHaveBeenCalledWith(
      'canvas.openAgentByConversationId',
      'session-123',
    );
  });

  it('opens the exact Cursor composer when the session id is a local composer', async () => {
    executeCommand.mockImplementation(async (command: string) => {
      if (command === 'composer.getComposerHandleById') return { composerId: 'session-123' };
    });

    await expect(tryOpenCompanionConversation('cursor', 'focus', 'session-123')).resolves.toBe(
      true,
    );

    expect(executeCommand).toHaveBeenCalledWith('canvas.openAgentByConversationId', 'session-123');
    expect(executeCommand).not.toHaveBeenCalledWith('composer.focusComposer');
  });

  it('opens the exact Codex conversation custom editor', async () => {
    await expect(tryOpenCompanionConversation('codex', 'focus', 'session-123')).resolves.toBe(true);

    expect(uriParse).toHaveBeenCalledWith('openai-codex://route/local/session-123');
    expect(executeCommand).toHaveBeenCalledWith(
      'vscode.openWith',
      expect.objectContaining({
        scheme: 'openai-codex',
        authority: 'route',
        path: '/local/session-123',
      }),
      'chatgpt.conversationEditor',
      { preview: false, preserveFocus: false },
    );
  });

  it('does not open a generic Codex UI while the launched session id is pending', async () => {
    vscodeEnv.appName = 'Cursor';

    await expect(
      tryOpenCompanionConversation('codex', 'focus', 'pending-codex-session'),
    ).resolves.toBe(false);

    expect(executeCommand).not.toHaveBeenCalled();
    expect(getExtension).not.toHaveBeenCalled();
  });

  it('does not open a generic Codex panel in Cursor when the exact conversation cannot be opened', async () => {
    vscodeEnv.appName = 'Cursor';
    executeCommand.mockImplementation(async (command: string) => {
      if (command === 'vscode.openWith' || command === 'vscode.open') {
        throw new Error('no custom editor');
      }
    });

    await expect(tryOpenCompanionConversation('codex', 'focus', 'session-123')).resolves.toBe(
      false,
    );

    expect(executeCommand.mock.calls.map((call) => call[0])).not.toContain('chatgpt.newCodexPanel');
    expect(executeCommand).not.toHaveBeenCalledWith('workbench.action.focusAuxiliaryBar');
  });

  it('does not reveal an unrelated Codex sidebar when the exact conversation cannot be opened', async () => {
    executeCommand.mockImplementation(async (command: string) => {
      if (command === 'vscode.openWith' || command === 'vscode.open') {
        throw new Error('no custom editor');
      }
    });

    await expect(tryOpenCompanionConversation('codex', 'focus', 'session-123')).resolves.toBe(
      false,
    );

    expect(executeCommand).not.toHaveBeenCalledWith('workbench.action.focusAuxiliaryBar');
    expect(executeCommand.mock.calls.map((call) => call[0])).not.toContain('chatgpt.newCodexPanel');
  });

  it('does not open a generic Cursor composer when launching without a session id', async () => {
    await tryOpenCompanionConversation('cursor', 'new');
    expect(executeCommand.mock.calls.map((call) => call[0])).not.toContain('composer.createNew');
    expect(executeCommand.mock.calls.map((call) => call[0])).not.toContain(
      'composer.createComposer',
    );
  });
});
