import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PersistedAgent } from '../../core/src/schemas.js';

// Mock os.homedir() so the watcher resolves to an isolated temp dir on every
// platform -- same technique fileStateAdapter.test.ts uses (a HOME-only env
// override isn't portable: os.homedir() reads USERPROFILE on Windows).
let tempHome: string;
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  return { ...actual, homedir: () => tempHome };
});

// Must import AFTER mock setup.
const { watchAgentStateFile } = await import('../src/agentStatePersistence.js');
const { LAYOUT_FILE_DIR, LAYOUT_FILE_POLL_INTERVAL_MS } = await import('../src/constants.js');

function stateFilePath(namespace: 'vscode' | 'standalone' = 'vscode'): string {
  return path.join(tempHome, LAYOUT_FILE_DIR, `${namespace}-state.json`);
}

function writeStateFile(agents: PersistedAgent[], namespace: 'vscode' | 'standalone' = 'vscode'): void {
  const filePath = stateFilePath(namespace);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify({ agents, seats: {} }, null, 2), 'utf-8');
}

const agentA: PersistedAgent = {
  id: 1,
  terminalName: 'Claude Code #1',
  jsonlFile: '/proj/a.jsonl',
  projectDir: '/proj',
  updatedAt: 1000,
};

describe('watchAgentStateFile', () => {
  let watcher: ReturnType<typeof watchAgentStateFile> | undefined;

  beforeEach(() => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pxl-agent-state-watch-test-'));
    vi.useFakeTimers();
  });

  afterEach(() => {
    watcher?.dispose();
    watcher = undefined;
    vi.useRealTimers();
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it('detects a change written after the watcher starts (polling path)', () => {
    writeStateFile([]);
    const onExternalChange = vi.fn();
    watcher = watchAgentStateFile('vscode', onExternalChange);

    // A later write, with a distinct mtime -- filesystems commonly have only
    // ~1s mtime resolution, so back-date the seed slightly to guarantee the
    // next write's mtime is strictly greater rather than depending on real
    // wall-clock time passing during the test.
    const past = new Date(Date.now() - 5000);
    fs.utimesSync(stateFilePath(), past, past);
    writeStateFile([agentA]);

    vi.advanceTimersByTime(LAYOUT_FILE_POLL_INTERVAL_MS);

    expect(onExternalChange).toHaveBeenCalledOnce();
    expect(onExternalChange).toHaveBeenCalledWith([agentA]);
  });

  it('ignores a malformed/missing agents field instead of throwing', () => {
    writeStateFile([]);
    const onExternalChange = vi.fn();
    watcher = watchAgentStateFile('vscode', onExternalChange);

    const past = new Date(Date.now() - 5000);
    fs.utimesSync(stateFilePath(), past, past);
    fs.writeFileSync(stateFilePath(), JSON.stringify({ seats: {} }), 'utf-8'); // no `agents` key

    vi.advanceTimersByTime(LAYOUT_FILE_POLL_INTERVAL_MS);

    expect(onExternalChange).toHaveBeenCalledWith([]);
  });

  it('markOwnWrite() suppresses the very next detected change, but not the one after', () => {
    writeStateFile([]);
    const onExternalChange = vi.fn();
    watcher = watchAgentStateFile('vscode', onExternalChange);

    // This process's own write -- flagged before it happens, same as every
    // real call site (AgentStateStore.onPersisted fires synchronously inside
    // persist(), right after adapter.saveAgents()).
    watcher.markOwnWrite();
    writeStateFile([agentA]);
    vi.advanceTimersByTime(LAYOUT_FILE_POLL_INTERVAL_MS);
    expect(onExternalChange).not.toHaveBeenCalled();

    // A genuine external write right after -- must NOT still be suppressed.
    const agentB: PersistedAgent = { ...agentA, id: 2 };
    writeStateFile([agentA, agentB]);
    vi.advanceTimersByTime(LAYOUT_FILE_POLL_INTERVAL_MS);
    expect(onExternalChange).toHaveBeenCalledOnce();
    expect(onExternalChange).toHaveBeenCalledWith([agentA, agentB]);
  });

  it('dispose() stops polling -- a later write never triggers the callback', () => {
    writeStateFile([]);
    const onExternalChange = vi.fn();
    watcher = watchAgentStateFile('vscode', onExternalChange);
    watcher.dispose();

    const past = new Date(Date.now() - 5000);
    fs.utimesSync(stateFilePath(), past, past);
    writeStateFile([agentA]);
    vi.advanceTimersByTime(LAYOUT_FILE_POLL_INTERVAL_MS * 3);

    expect(onExternalChange).not.toHaveBeenCalled();
  });

  it('a namespace with no state file yet stays silent until one appears', () => {
    // No writeStateFile() call at all -- the file doesn't exist when the
    // watcher starts (fresh install, this namespace never persisted before).
    const onExternalChange = vi.fn();
    watcher = watchAgentStateFile('vscode', onExternalChange);

    vi.advanceTimersByTime(LAYOUT_FILE_POLL_INTERVAL_MS * 2);
    expect(onExternalChange).not.toHaveBeenCalled();

    writeStateFile([agentA]);
    vi.advanceTimersByTime(LAYOUT_FILE_POLL_INTERVAL_MS);
    expect(onExternalChange).toHaveBeenCalledWith([agentA]);
  });
});
