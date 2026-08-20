import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StateAdapter } from '../../core/src/adapter.js';
import { AgentRuntime } from '../src/agentRuntime.js';
import { AgentStateStore } from '../src/agentStateStore.js';
import { claudeProvider } from '../src/providers/hook/claude/claude.js';
import type { AgentState, PersistedAgent } from '../src/types.js';

function createTestAgent(overrides: Partial<AgentState> = {}): AgentState {
  return {
    id: 1,
    sessionId: 'sess-1',
    terminalRef: undefined,
    isExternal: true,
    projectDir: '/test',
    jsonlFile: '/test/session.jsonl',
    fileOffset: 0,
    lineBuffer: '',
    activeToolIds: new Set(),
    activeToolStatuses: new Map(),
    activeToolNames: new Map(),
    activeSubagentToolIds: new Map(),
    activeSubagentToolNames: new Map(),
    backgroundAgentToolIds: new Set(),
    isWaiting: false,
    permissionSent: false,
    hadToolsInTurn: false,
    lastDataAt: 0,
    linesProcessed: 0,
    seenUnknownRecordTypes: new Set(),
    hookDelivered: false,
    contextTokens: 0,
    maxContextTokens: 200_000,
    ...overrides,
  } as AgentState;
}

function createMockAdapter(initial: PersistedAgent[] = []): StateAdapter & {
  saved: PersistedAgent[][];
} {
  let current = initial;
  const saved: PersistedAgent[][] = [];
  return {
    saved,
    loadAgents: () => current,
    saveAgents: (agents) => {
      current = agents;
      saved.push(agents);
    },
    loadSeats: () => ({}),
    saveSeats: () => {},
    getSetting: <T>(_key: string, defaultValue: T): T => defaultValue,
    setSetting: vi.fn<(key: string, value: unknown) => void>(),
  };
}

/**
 * Restored agents must keep their palette/hueShift across server restarts.
 *
 * These tests use a mock adapter (mirror of backgroundAgents.test.ts's
 * fakeAdapter) for the in-memory PersistedAgent[] the adapter hands back.
 * Disk is touched only for the existence gate: restoreExternalAgents skips
 * agents whose jsonlFile doesn't exist, so each test creates one empty file.
 * No FileStateAdapter, no HOME/USERPROFILE override, no state-file I/O.
 */
describe('AgentRuntime -- restore preserves palette/hueShift', () => {
  let tmpDir: string;
  let jsonlPath: string;
  let runtime: AgentRuntime | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pxl-restore-pal-'));
    jsonlPath = path.join(tmpDir, 'session.jsonl');
    fs.writeFileSync(jsonlPath, '');
  });

  afterEach(() => {
    // Dispose BEFORE cleaning the tmp dir: AgentRuntime.dispose() calls
    // removeAgent() for every tracked agent, which calls store.persist();
    // if the runtime is disposed mid-test (between a persist and a fresh
    // adapter's load) it can clobber in-memory state.
    runtime?.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('restoreExternalAgents keeps palette/hueShift from the persisted record', () => {
    const persisted: PersistedAgent[] = [
      {
        id: 7,
        sessionId: 'sess-restore',
        terminalName: '',
        isExternal: true,
        jsonlFile: jsonlPath,
        projectDir: tmpDir,
        palette: 3,
        hueShift: 90,
      },
    ];
    const store = new AgentStateStore();
    store.setAdapter(createMockAdapter(persisted));
    runtime = new AgentRuntime(store, new Map([[claudeProvider.id, claudeProvider]]));

    runtime.restoreExternalAgents();

    const agent = store.get(7);
    expect(agent).toBeDefined();
    expect(agent?.palette).toBe(3);
    expect(agent?.hueShift).toBe(90);
  });

  it('infers Codex for legacy records that were persisted without providerId', () => {
    const codexDir = path.join(tmpDir, '.codex', 'sessions', '2026', '08', '19');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexTranscript = path.join(codexDir, 'rollout-legacy.jsonl');
    fs.writeFileSync(codexTranscript, '');
    const persisted: PersistedAgent[] = [
      {
        id: 8,
        sessionId: 'codex-legacy',
        terminalName: '',
        isExternal: true,
        jsonlFile: codexTranscript,
        projectDir: tmpDir,
      },
    ];
    const store = new AgentStateStore();
    store.setAdapter(createMockAdapter(persisted));
    runtime = new AgentRuntime(store, new Map([[claudeProvider.id, claudeProvider]]));

    runtime.restoreExternalAgents();

    expect(store.get(8)?.providerId).toBe('codex');
  });

  it('repairs a persisted Codex rollout filename back to the real session id on restore', () => {
    const codexDir = path.join(tmpDir, '.codex', 'sessions', '2026', '08', '20');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexTranscript = path.join(
      codexDir,
      'rollout-2026-08-20T19-48-26-01a01c36-28d8-7ad3-93a6-94478642ccbd.jsonl',
    );
    fs.writeFileSync(
      codexTranscript,
      JSON.stringify({ type: 'session_meta', payload: { cwd: '/workspace/codex-project' } }) + '\n',
    );
    const persisted: PersistedAgent[] = [
      {
        id: 10,
        sessionId: 'rollout-2026-08-20T19-48-26-01a01c36-28d8-7ad3-93a6-94478642ccbd',
        terminalName: '',
        isExternal: true,
        jsonlFile: codexTranscript,
        projectDir: tmpDir,
      },
    ];
    const store = new AgentStateStore();
    const adapter = createMockAdapter(persisted);
    store.setAdapter(adapter);
    runtime = new AgentRuntime(store, new Map([[claudeProvider.id, claudeProvider]]));

    runtime.restoreExternalAgents();

    expect(store.get(10)?.providerId).toBe('codex');
    expect(store.get(10)?.sessionId).toBe('01a01c36-28d8-7ad3-93a6-94478642ccbd');
    expect(adapter.saved.at(-1)?.[0]?.sessionId).toBe('01a01c36-28d8-7ad3-93a6-94478642ccbd');
  });

  it('persist() retains the provider and visual identity across a runtime restart', () => {
    // Phase 1: persist an agent with a non-default provider and visual identity, then capture the
    // record the adapter received.
    const storeA = new AgentStateStore();
    const adapterA = createMockAdapter();
    storeA.setAdapter(adapterA);
    runtime = new AgentRuntime(storeA, new Map([[claudeProvider.id, claudeProvider]]));
    storeA.set(
      42,
      createTestAgent({
        id: 42,
        sessionId: 'sess-rt',
        jsonlFile: jsonlPath,
        projectDir: tmpDir,
        providerId: 'codex',
        palette: 5,
        hueShift: 270,
      }),
    );
    storeA.persist();

    // Capture the record our explicit persist() wrote BEFORE disposing
    // the runtime: dispose() walks the store and persists removals, which
    // would otherwise clobber the captured record or push an empty entry
    // onto `saved`.
    expect(adapterA.saved.length).toBeGreaterThanOrEqual(1);
    const persisted = adapterA.saved[0];
    expect(persisted[0].palette).toBe(5);
    expect(persisted[0].hueShift).toBe(270);
    expect(persisted[0].providerId).toBe('codex');

    runtime.dispose();
    runtime = undefined;

    // Phase 2: a fresh store + runtime restore from the record phase 1
    // wrote. The new adapter hands back exactly what phase 1 persisted.
    const storeB = new AgentStateStore();
    storeB.setAdapter(createMockAdapter(persisted));
    runtime = new AgentRuntime(storeB, new Map([[claudeProvider.id, claudeProvider]]));
    runtime.restoreExternalAgents();

    const restored = storeB.get(42);
    expect(restored).toBeDefined();
    expect(restored?.palette).toBe(5);
    expect(restored?.hueShift).toBe(270);
    expect(restored?.providerId).toBe('codex');
  });

  it('assigns a fresh palette when the persisted record has no palette', () => {
    const persisted: PersistedAgent[] = [
      {
        id: 9,
        sessionId: 'sess-fresh',
        terminalName: '',
        isExternal: true,
        jsonlFile: jsonlPath,
        projectDir: tmpDir,
        // palette/hueShift intentionally omitted
      },
    ];
    const store = new AgentStateStore();
    store.setAdapter(createMockAdapter(persisted));
    runtime = new AgentRuntime(store, new Map([[claudeProvider.id, claudeProvider]]));

    runtime.restoreExternalAgents();

    const agent = store.get(9);
    expect(agent).toBeDefined();
    // assignPaletteIfNeeded fills in [0, 6) with hueShift 0 on an empty
    // store (first round). Assert "set to a valid value" rather than
    // re-deriving the exact algorithm.
    expect(agent?.palette).toBeGreaterThanOrEqual(0);
    expect(agent?.palette).toBeLessThan(6);
    expect(agent?.hueShift).toBe(0);
  });

  it('does not wipe a persisted agent whose jsonlFile transiently fails the existence check', () => {
    // Regression test for a real data-loss bug: restoreExternalAgents() used
    // to call store.persist() unconditionally at the end of every pass. Since
    // persist() does a full overwrite from the live in-memory store, a pass
    // that skipped ONE entry (its jsonlFile didn't exist YET, or momentarily
    // failed the check) would permanently erase that entry's name/palette/
    // hueShift from disk -- even though the file reappearing moments later
    // (or the next restore attempt) should have recovered it. This mirrors
    // the VS Code adapter's equivalent bug with terminal-based agents restored
    // after a full editor restart (vscode.window.terminals repopulates
    // asynchronously and isn't guaranteed ready for the first restore pass).
    const missingJsonlPath = path.join(tmpDir, 'not-written-yet.jsonl');
    const persisted: PersistedAgent[] = [
      {
        id: 20,
        sessionId: 'sess-present',
        terminalName: '',
        isExternal: true,
        jsonlFile: jsonlPath, // exists -- restorable this pass
        projectDir: tmpDir,
        label: 'present-agent',
        palette: 2,
        hueShift: 45,
      },
      {
        id: 21,
        sessionId: 'sess-missing',
        terminalName: '',
        isExternal: true,
        jsonlFile: missingJsonlPath, // doesn't exist yet -- skipped this pass
        projectDir: tmpDir,
        label: 'missing-agent',
        palette: 4,
        hueShift: 180,
      },
    ];
    const adapter = createMockAdapter(persisted);
    const store = new AgentStateStore();
    store.setAdapter(adapter);
    runtime = new AgentRuntime(store, new Map([[claudeProvider.id, claudeProvider]]));

    runtime.restoreExternalAgents();

    // Agent 20 restored; agent 21 correctly skipped this pass.
    expect(store.get(20)).toBeDefined();
    expect(store.get(21)).toBeUndefined();

    // The critical assertion: nothing was written to disk. If it had been,
    // the adapter's backing list would now be missing agent 21 entirely.
    expect(adapter.saved.length).toBe(0);
    expect(adapter.loadAgents()).toEqual(persisted);

    // Once the file actually appears, a later restore pass (e.g. the next
    // webviewReady/tick) recovers agent 21 with its original identity intact.
    fs.writeFileSync(missingJsonlPath, '');
    runtime.restoreExternalAgents();

    const recovered = store.get(21);
    expect(recovered).toBeDefined();
    expect(recovered?.label).toBe('missing-agent');
    expect(recovered?.palette).toBe(4);
    expect(recovered?.hueShift).toBe(180);
  });
});
