import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { StateAdapter } from '../../core/src/adapter.js';
import { AgentStateStore } from '../src/agentStateStore.js';
import type { AgentState, PersistedAgent } from '../src/types.js';

function createMockAdapter(): StateAdapter {
  return {
    loadAgents: vi.fn(() => []),
    saveAgents: vi.fn(),
    loadSeats: vi.fn(() => ({})),
    saveSeats: vi.fn(),
    getSetting: <T>(_k: string, d: T): T => d,
    setSetting: vi.fn<(key: string, value: unknown) => void>(),
  };
}

function createTestAgent(overrides: Partial<AgentState> = {}): AgentState {
  return {
    id: 1,
    sessionId: 'sess-1',
    terminalRef: undefined,
    isExternal: false,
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

describe('AgentStateStore', () => {
  let store: AgentStateStore;

  beforeEach(() => {
    store = new AgentStateStore();
  });

  describe('CRUD operations', () => {
    it('set and get', () => {
      const agent = createTestAgent({ id: 1 });
      store.set(1, agent);
      expect(store.get(1)).toBe(agent);
    });

    it('has returns true for existing agents', () => {
      store.set(1, createTestAgent({ id: 1 }));
      expect(store.has(1)).toBe(true);
      expect(store.has(99)).toBe(false);
    });

    it('delete removes agent', () => {
      store.set(1, createTestAgent({ id: 1 }));
      expect(store.delete(1)).toBe(true);
      expect(store.has(1)).toBe(false);
      expect(store.delete(1)).toBe(false);
    });

    it('clear removes all agents', () => {
      store.set(1, createTestAgent({ id: 1 }));
      store.set(2, createTestAgent({ id: 2 }));
      store.clear();
      expect(store.size).toBe(0);
    });

    it('size tracks mutations', () => {
      expect(store.size).toBe(0);
      store.set(1, createTestAgent({ id: 1 }));
      expect(store.size).toBe(1);
      store.set(2, createTestAgent({ id: 2 }));
      expect(store.size).toBe(2);
      store.delete(1);
      expect(store.size).toBe(1);
    });
  });

  describe('iteration', () => {
    it('keys returns agent IDs', () => {
      store.set(1, createTestAgent({ id: 1 }));
      store.set(5, createTestAgent({ id: 5 }));
      expect([...store.keys()]).toEqual([1, 5]);
    });

    it('values returns agents', () => {
      const a1 = createTestAgent({ id: 1 });
      const a2 = createTestAgent({ id: 2 });
      store.set(1, a1);
      store.set(2, a2);
      expect([...store.values()]).toEqual([a1, a2]);
    });

    it('entries returns [id, agent] pairs', () => {
      const a1 = createTestAgent({ id: 1 });
      store.set(1, a1);
      expect([...store.entries()]).toEqual([[1, a1]]);
    });

    it('forEach iterates over agents', () => {
      store.set(1, createTestAgent({ id: 1 }));
      store.set(2, createTestAgent({ id: 2 }));
      const ids: number[] = [];
      store.forEach((_agent, id) => ids.push(id));
      expect(ids).toEqual([1, 2]);
    });

    it('Symbol.iterator enables for...of', () => {
      const a1 = createTestAgent({ id: 1 });
      store.set(1, a1);
      const result: Array<[number, AgentState]> = [];
      for (const entry of store) {
        result.push(entry);
      }
      expect(result).toEqual([[1, a1]]);
    });

    it('spread operator works on values', () => {
      store.set(1, createTestAgent({ id: 1 }));
      store.set(2, createTestAgent({ id: 2 }));
      const agents = [...store.values()];
      expect(agents).toHaveLength(2);
    });
  });

  describe('persistence', () => {
    it('persist calls adapter.saveAgents with correct shape', () => {
      const adapter = createMockAdapter();
      store.setAdapter(adapter);
      store.set(
        1,
        createTestAgent({
          id: 1,
          sessionId: 'sess-1',
          projectDir: '/proj',
          jsonlFile: '/proj/sess-1.jsonl',
          folderName: 'my-folder',
          label: 'Ada',
          teamName: 'team-a',
          agentName: undefined,
          isTeamLead: true,
        }),
      );

      store.persist();

      expect(adapter.saveAgents).toHaveBeenCalledOnce();
      const saved = (adapter.saveAgents as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as PersistedAgent[];
      expect(saved).toHaveLength(1);
      expect(saved[0].id).toBe(1);
      expect(saved[0].sessionId).toBe('sess-1');
      expect(saved[0].terminalName).toBe('');
      expect(saved[0].projectDir).toBe('/proj');
      expect(saved[0].jsonlFile).toBe('/proj/sess-1.jsonl');
      expect(saved[0].folderName).toBe('my-folder');
      expect(saved[0].label).toBe('Ada');
      expect(saved[0].teamName).toBe('team-a');
      expect(saved[0].isTeamLead).toBe(true);
    });

    it('persist without adapter is a no-op', () => {
      store.set(1, createTestAgent({ id: 1 }));
      // Should not throw
      store.persist();
    });

    it('loadPersistedAgents returns data from adapter', () => {
      const adapter = createMockAdapter();
      const persisted: PersistedAgent[] = [
        { id: 1, terminalName: 'term-1', jsonlFile: '/a.jsonl', projectDir: '/proj' },
        { id: 2, terminalName: 'term-2', jsonlFile: '/b.jsonl', projectDir: '/proj' },
      ];
      (adapter.loadAgents as ReturnType<typeof vi.fn>).mockReturnValue(persisted);
      store.setAdapter(adapter);

      expect(store.loadPersistedAgents()).toBe(persisted);
    });

    it('loadPersistedAgents without adapter returns empty array', () => {
      expect(store.loadPersistedAgents()).toEqual([]);
    });

    it('persist stamps updatedAt only for a markDirty()-ed id, preserving the clock of any other', () => {
      const adapter = createMockAdapter();
      store.setAdapter(adapter);
      store.set(1, createTestAgent({ id: 1, updatedAt: 12345 }));
      store.set(2, createTestAgent({ id: 2, updatedAt: 12345 }));
      store.markDirty(1);

      const before = Date.now();
      store.persist();

      const saved = (adapter.saveAgents as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as PersistedAgent[];
      const [a1, a2] = saved;
      expect(a1.updatedAt).toBeGreaterThanOrEqual(before);
      expect(a2.updatedAt).toBe(12345); // untouched -- never marked dirty
    });

    it('an id with no updatedAt yet and never marked dirty persists as undefined (not stamped)', () => {
      const adapter = createMockAdapter();
      store.setAdapter(adapter);
      store.set(1, createTestAgent({ id: 1 }));

      store.persist();

      const saved = (adapter.saveAgents as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as PersistedAgent[];
      expect(saved[0].updatedAt).toBeUndefined();
    });

    it('markDirty is consumed by the next persist() -- a second persist() without a new markDirty() call keeps the stamped clock', () => {
      const adapter = createMockAdapter();
      store.setAdapter(adapter);
      store.set(1, createTestAgent({ id: 1 }));
      store.markDirty(1);
      store.persist();
      const firstStamp = (adapter.saveAgents as ReturnType<typeof vi.fn>).mock
        .calls[0][0][0].updatedAt as number;

      store.persist(); // no markDirty() this time

      const secondStamp = (adapter.saveAgents as ReturnType<typeof vi.fn>).mock
        .calls[1][0][0].updatedAt as number;
      expect(secondStamp).toBe(firstStamp);
    });

    it('setArchived marks the agent dirty implicitly', () => {
      const adapter = createMockAdapter();
      store.setAdapter(adapter);
      store.set(1, createTestAgent({ id: 1 }));

      store.setArchived(1, true);
      store.persist();

      const saved = (adapter.saveAgents as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as PersistedAgent[];
      expect(saved[0].updatedAt).toBeDefined();
    });

    it('setArchived(id, archived, false) does not mark dirty (adopting an external decision)', () => {
      const adapter = createMockAdapter();
      store.setAdapter(adapter);
      store.set(1, createTestAgent({ id: 1, updatedAt: 500 }));

      store.setArchived(1, true, false);
      store.persist();

      const saved = (adapter.saveAgents as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as PersistedAgent[];
      // Not stamped fresh -- the clock this window last knew about (500)
      // survives untouched, exactly as if nothing local happened.
      expect(saved[0].updatedAt).toBe(500);
    });
  });

  // The actual cross-window data-loss fix: persist() used to reconstruct the
  // saved array purely from the local Map, silently erasing any agent this
  // window never loaded. These pin the merge algorithm described in
  // AgentStateStore.persist()'s comment.
  describe('cross-window merge (persist against lastDiskSnapshot)', () => {
    it('an id that exists only on disk (never loaded locally) is preserved verbatim, not deleted', () => {
      const adapter = createMockAdapter();
      const foreignAgent: PersistedAgent = {
        id: 99,
        terminalName: 'Other Window Terminal',
        jsonlFile: '/other/session.jsonl',
        projectDir: '/other',
        updatedAt: 111,
      };
      (adapter.loadAgents as ReturnType<typeof vi.fn>).mockReturnValue([foreignAgent]);
      store.setAdapter(adapter); // seeds lastDiskSnapshot from loadAgents()
      store.set(1, createTestAgent({ id: 1 })); // this window's own agent

      store.persist();

      const saved = (adapter.saveAgents as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as PersistedAgent[];
      expect(saved).toHaveLength(2);
      expect(saved.find((a) => a.id === 99)).toEqual(foreignAgent);
      expect(saved.find((a) => a.id === 1)).toBeDefined();
    });

    it('an id known both locally and on disk: a newer disk copy wins when local was not just marked dirty', () => {
      const adapter = createMockAdapter();
      const newerDiskCopy: PersistedAgent = {
        id: 1,
        terminalName: 'term-1',
        jsonlFile: '/proj/1.jsonl',
        projectDir: '/proj',
        label: 'Renamed elsewhere',
        updatedAt: 2000,
      };
      (adapter.loadAgents as ReturnType<typeof vi.fn>).mockReturnValue([newerDiskCopy]);
      store.setAdapter(adapter);
      // This window's own (stale) copy of the same agent, older clock, no markDirty().
      store.set(1, createTestAgent({ id: 1, label: 'Local stale label', updatedAt: 1000 }));

      store.persist();

      const saved = (adapter.saveAgents as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as PersistedAgent[];
      expect(saved).toHaveLength(1);
      expect(saved[0]).toEqual(newerDiskCopy);
    });

    it('a dirty local edit wins outright even over a technically-newer disk clock', () => {
      const adapter = createMockAdapter();
      const diskCopy: PersistedAgent = {
        id: 1,
        terminalName: 'term-1',
        jsonlFile: '/proj/1.jsonl',
        projectDir: '/proj',
        label: 'Disk label',
        updatedAt: 999_999_999_999, // deliberately far in the future
      };
      (adapter.loadAgents as ReturnType<typeof vi.fn>).mockReturnValue([diskCopy]);
      store.setAdapter(adapter);
      store.set(1, createTestAgent({ id: 1, label: 'Just edited locally', updatedAt: 1 }));
      store.markDirty(1);

      store.persist();

      const saved = (adapter.saveAgents as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as PersistedAgent[];
      expect(saved).toHaveLength(1);
      expect(saved[0].label).toBe('Just edited locally');
    });

    it('local wins when its clock is newer than disk', () => {
      const adapter = createMockAdapter();
      const olderDiskCopy: PersistedAgent = {
        id: 1,
        terminalName: 'term-1',
        jsonlFile: '/proj/1.jsonl',
        projectDir: '/proj',
        label: 'Old',
        updatedAt: 100,
      };
      (adapter.loadAgents as ReturnType<typeof vi.fn>).mockReturnValue([olderDiskCopy]);
      store.setAdapter(adapter);
      store.set(1, createTestAgent({ id: 1, label: 'Newer local', updatedAt: 200 }));

      store.persist();

      const saved = (adapter.saveAgents as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as PersistedAgent[];
      expect(saved[0].label).toBe('Newer local');
    });

    it('an id only local (brand new, never on disk) is included regardless of clock', () => {
      const adapter = createMockAdapter();
      store.setAdapter(adapter); // loadAgents() defaults to []
      store.set(1, createTestAgent({ id: 1 })); // no updatedAt at all

      store.persist();

      const saved = (adapter.saveAgents as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as PersistedAgent[];
      expect(saved).toHaveLength(1);
      expect(saved[0].id).toBe(1);
    });

    it('updateDiskSnapshot lets a later persist() protect an id learned about after boot', () => {
      const adapter = createMockAdapter();
      store.setAdapter(adapter); // boots with an empty disk snapshot
      store.set(1, createTestAgent({ id: 1 }));

      // Simulate the watcher (agentStatePersistence.ts) reading a change from
      // another window mid-session: a foreign id this window never loaded.
      const foreignAgent: PersistedAgent = {
        id: 42,
        terminalName: 'Another Window',
        jsonlFile: '/other/42.jsonl',
        projectDir: '/other',
        updatedAt: 500,
      };
      store.updateDiskSnapshot([foreignAgent]);

      store.persist();

      const saved = (adapter.saveAgents as ReturnType<typeof vi.fn>).mock
        .calls[0][0] as PersistedAgent[];
      expect(saved.find((a) => a.id === 42)).toEqual(foreignAgent);
    });

    it('a stable state produces a stable merge across repeated persist() calls (no oscillation)', () => {
      const adapter = createMockAdapter();
      store.setAdapter(adapter);
      store.set(1, createTestAgent({ id: 1, label: 'Stable' }));
      store.markDirty(1);

      store.persist();
      const firstSaved = (adapter.saveAgents as ReturnType<typeof vi.fn>).mock.calls[0][0][0]
        .updatedAt as number;

      store.persist(); // no new markDirty() -- local.updatedAt should tie disk's, local still wins (>=)

      const secondSaved = (adapter.saveAgents as ReturnType<typeof vi.fn>).mock.calls[1][0][0];
      expect(secondSaved.label).toBe('Stable');
      expect(secondSaved.updatedAt).toBe(firstSaved);
    });
  });

  describe('adapter management', () => {
    it('setAdapter and getAdapter', () => {
      expect(store.getAdapter()).toBeUndefined();
      const adapter = createMockAdapter();
      store.setAdapter(adapter);
      expect(store.getAdapter()).toBe(adapter);
    });
  });

  describe('counter refs', () => {
    it('nextAgentId is a shared ref', () => {
      const ref = store.nextAgentId;
      expect(ref.current).toBe(1);
      ref.current = 10;
      expect(store.nextAgentId.current).toBe(10);
    });

    it('nextTerminalIndex is a shared ref', () => {
      const ref = store.nextTerminalIndex;
      expect(ref.current).toBe(1);
      ref.current = 5;
      expect(store.nextTerminalIndex.current).toBe(5);
    });
  });

  describe('events', () => {
    it('agentAdded fires on set() for new agent', () => {
      const cb = vi.fn();
      store.on('agentAdded', cb);
      const agent = createTestAgent({ id: 1 });
      store.set(1, agent);
      expect(cb).toHaveBeenCalledOnce();
      expect(cb).toHaveBeenCalledWith(1, agent);
    });

    it('agentAdded does NOT fire on set() for existing agent (overwrite)', () => {
      const cb = vi.fn();
      store.set(1, createTestAgent({ id: 1 }));
      store.on('agentAdded', cb);
      store.set(1, createTestAgent({ id: 1, sessionId: 'new-session' }));
      expect(cb).not.toHaveBeenCalled();
    });

    it('agentRemoved fires on delete() for existing agent', () => {
      const cb = vi.fn();
      store.set(1, createTestAgent({ id: 1 }));
      store.on('agentRemoved', cb);
      store.delete(1);
      expect(cb).toHaveBeenCalledOnce();
      expect(cb).toHaveBeenCalledWith(1);
    });

    it('agentRemoved does NOT fire on delete() for non-existent agent', () => {
      const cb = vi.fn();
      store.on('agentRemoved', cb);
      store.delete(99);
      expect(cb).not.toHaveBeenCalled();
    });

    it('off() unsubscribes listener', () => {
      const cb = vi.fn();
      store.on('agentAdded', cb);
      store.off('agentAdded', cb);
      store.set(1, createTestAgent({ id: 1 }));
      expect(cb).not.toHaveBeenCalled();
    });

    it('dispose() removes all listeners', () => {
      const addCb = vi.fn();
      const removeCb = vi.fn();
      store.on('agentAdded', addCb);
      store.on('agentRemoved', removeCb);
      store.dispose();
      store.set(1, createTestAgent({ id: 1 }));
      store.delete(1);
      expect(addCb).not.toHaveBeenCalled();
      expect(removeCb).not.toHaveBeenCalled();
    });

    it('multiple listeners both fire', () => {
      const cb1 = vi.fn();
      const cb2 = vi.fn();
      store.on('agentAdded', cb1);
      store.on('agentAdded', cb2);
      store.set(1, createTestAgent({ id: 1 }));
      expect(cb1).toHaveBeenCalledOnce();
      expect(cb2).toHaveBeenCalledOnce();
    });
  });
});
