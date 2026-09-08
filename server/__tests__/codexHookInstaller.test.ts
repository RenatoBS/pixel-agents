import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tmpBase: string;

vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  return { ...actual, homedir: () => tmpBase };
});

const { areHooksInstalled, installHooks, uninstallHooks } =
  await import('../src/providers/hook/codex/codexHookInstaller.js');

function hooksPath(): string {
  return path.join(tmpBase, '.codex', 'hooks.json');
}

function readHooks(): Record<string, Array<{ hooks: Array<{ command: string }> }>> {
  const config = JSON.parse(fs.readFileSync(hooksPath(), 'utf-8')) as {
    hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  };
  return config.hooks;
}

describe('codexHookInstaller', () => {
  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'pxl-codex-hook-test-'));
    fs.mkdirSync(path.join(tmpBase, '.codex'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it('migrates legacy Claude hook entries to the Codex hook script', () => {
    fs.writeFileSync(
      hooksPath(),
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              matcher: '',
              hooks: [
                {
                  type: 'command',
                  command: `node "${path.join(tmpBase, '.pixel-agents', 'hooks', 'claude-hook.js')}"`,
                  timeout: 5,
                },
              ],
            },
          ],
        },
      }),
    );

    expect(areHooksInstalled()).toBe(false);
    installHooks();

    for (const entries of Object.values(readHooks())) {
      expect(entries).toHaveLength(1);
      expect(entries[0].hooks[0].command).toContain('codex-hook.js');
      expect(entries[0].hooks[0].command).not.toContain('claude-hook.js');
    }
    expect(areHooksInstalled()).toBe(true);
  });

  it('removes both current and legacy Pixel Agents entries on uninstall', () => {
    installHooks();
    const hooks = readHooks();
    hooks.SessionStart.push({
      hooks: [
        { command: `node "${path.join(tmpBase, '.pixel-agents', 'hooks', 'claude-hook.js')}"` },
      ],
    });
    fs.writeFileSync(hooksPath(), JSON.stringify({ hooks }));

    uninstallHooks();

    expect(JSON.parse(fs.readFileSync(hooksPath(), 'utf-8')).hooks).toBeUndefined();
  });
});
