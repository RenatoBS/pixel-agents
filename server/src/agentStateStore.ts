import { EventEmitter } from 'node:events';
import { appendFileSync } from 'node:fs';

import type { StateAdapter } from '../../core/src/adapter.js';
import type { AgentState, PersistedAgent } from './types.js';

/**
 * CI / e2e diagnostics: when PIXEL_AGENTS_DEBUG_LOG points to a writable
 * path, every broadcast is appended there with a timestamp. The test fixture
 * attaches the resulting file to Allure so failures can be analyzed without
 * local repro. Zero cost when the env var is unset.
 */
const DEBUG_LOG_PATH = process.env['PIXEL_AGENTS_DEBUG_LOG'];

function debugLogBroadcast(message: Record<string, unknown>): void {
  if (!DEBUG_LOG_PATH) return;
  try {
    const t = message.type as string;
    const id = message.id;
    const extras: string[] = [];
    if (id !== undefined) extras.push(`id=${id}`);
    if ('toolName' in message) extras.push(`toolName=${message.toolName}`);
    if ('status' in message) extras.push(`status=${message.status}`);
    if ('parentToolId' in message) extras.push(`parentToolId=${message.parentToolId}`);
    if ('toolId' in message) extras.push(`toolId=${message.toolId}`);
    appendFileSync(DEBUG_LOG_PATH, `${new Date().toISOString()} BCAST ${t} ${extras.join(' ')}\n`);
  } catch {
    /* never crash on diagnostic failure */
  }
}

/** Typed event map for AgentStateStore. */
export interface StoreEvents {
  agentAdded: (id: number, agent: AgentState) => void;
  agentRemoved: (id: number) => void;
  agentUpdated: (id: number, agent: AgentState, field: string) => void;
  /** A top-level agent was archived by the user from Pixel Agents. Still in
   *  the Map (see setArchived), just hidden from the office. */
  agentArchived: (id: number, agent: AgentState) => void;
  /** A previously archived agent was restored back to the office. */
  agentUnarchived: (id: number, agent: AgentState) => void;
  broadcast: (message: Record<string, unknown>) => void;
}

/**
 * Centralized owner of the agents Map. Wraps a private Map<number, AgentState>
 * and exposes Map-compatible read/write methods. Emits typed events on
 * set()/delete() for reactive state changes.
 */
export class AgentStateStore {
  private readonly agents = new Map<number, AgentState>();
  private readonly emitter = new EventEmitter();
  readonly nextAgentId = { current: 1 };
  readonly nextTerminalIndex = { current: 1 };
  private adapter: StateAdapter | undefined;
  /** Ids whose identity/lifecycle fields were intentionally changed since the
   *  last persist() -- see AgentState.updatedAt's doc comment. Consumed (and
   *  cleared) by persist(): only these ids get a fresh updatedAt stamp, so an
   *  agent this window never touched keeps whatever clock it already had. */
  private readonly dirty = new Set<number>();
  /** Ids explicitly removed via delete() since the last persist() -- a real
   *  tombstone, not just "absent from this window's Map". Consumed (and
   *  cleared) by persist(): normally an id missing from `local` but present
   *  in `lastDiskSnapshot` is kept verbatim (another window may just not have
   *  synced it in yet), but a ended-up-here id must NOT be resurrected from
   *  disk -- this window just deleted it on purpose (removeAgent). Without
   *  this, removeArchivedAgent's delete would be undone by the very persist()
   *  call meant to write it, because lastDiskSnapshot still had the old
   *  (pre-delete) entry. */
  private readonly pendingDeletes = new Set<number>();
  /** Cache of the last known on-disk state, by id -- seeded from the adapter
   *  in setAdapter() and refreshed by agentStatePersistence.ts's watcher on
   *  every external change it reads. persist()'s merge uses this to know
   *  which ids exist on disk that this window's local Map doesn't have
   *  (never delete them -- the actual cross-window data-loss fix) and, for
   *  ids in both, which side is newer. Standalone (single process, no
   *  watcher) just never updates this past its initial boot seed -- persist()
   *  still works, it only ever sees "local vs. what was on disk at startup". */
  private lastDiskSnapshot = new Map<number, PersistedAgent>();
  /** Fires after every successful persist() writes to disk. The only
   *  consumer today is PixelAgentsViewProvider.ts's agentStatePersistence.ts
   *  watcher (markOwnWrite(), so it doesn't mistake this write for an
   *  external one) -- kept as a generic hook rather than a direct dependency
   *  so this class stays ignorant of that VS Code-only concern (standalone
   *  never sets it). */
  onPersisted?: () => void;

  // ── Adapter ──────────────────────────────────────────────────

  setAdapter(adapter: StateAdapter): void {
    this.adapter = adapter;
    this.lastDiskSnapshot = new Map(adapter.loadAgents().map((a) => [a.id, a]));
  }

  /** Refresh the cached "last known disk state" -- called by
   *  agentStatePersistence.ts's watcher whenever it reads a fresh external
   *  version of the state file (own writes are excluded via markOwnWrite()).
   *  See lastDiskSnapshot's doc comment for what this feeds into. */
  updateDiskSnapshot(agents: PersistedAgent[]): void {
    this.lastDiskSnapshot = new Map(agents.map((a) => [a.id, a]));
  }

  getAdapter(): StateAdapter | undefined {
    return this.adapter;
  }

  // ── Map-compatible read ──────────────────────────────────────

  get(id: number): AgentState | undefined {
    return this.agents.get(id);
  }

  has(id: number): boolean {
    return this.agents.has(id);
  }

  get size(): number {
    return this.agents.size;
  }

  keys(): MapIterator<number> {
    return this.agents.keys();
  }

  values(): MapIterator<AgentState> {
    return this.agents.values();
  }

  entries(): MapIterator<[number, AgentState]> {
    return this.agents.entries();
  }

  forEach(
    cb: (agent: AgentState, id: number, map: Map<number, AgentState>) => void,
    thisArg?: unknown,
  ): void {
    this.agents.forEach(cb, thisArg);
  }

  [Symbol.iterator](): MapIterator<[number, AgentState]> {
    return this.agents[Symbol.iterator]();
  }

  // ── Event subscription ───────────────────────────────────────

  on<K extends keyof StoreEvents>(event: K, listener: StoreEvents[K]): this {
    this.emitter.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  off<K extends keyof StoreEvents>(event: K, listener: StoreEvents[K]): this {
    this.emitter.off(event, listener as (...args: unknown[]) => void);
    return this;
  }

  // ── Map-compatible write (emits events) ─────────────────────

  set(id: number, agent: AgentState): this {
    const isNew = !this.agents.has(id);
    this.agents.set(id, agent);
    if (isNew) {
      this.emitter.emit('agentAdded', id, agent);
    }
    return this;
  }

  delete(id: number): boolean {
    const existed = this.agents.delete(id);
    if (existed) {
      this.pendingDeletes.add(id);
      this.emitter.emit('agentRemoved', id);
    }
    return existed;
  }

  clear(): void {
    this.agents.clear();
  }

  /**
   * Archive or unarchive a top-level agent in place. The agent stays in the
   * Map either way (see persist()'s comment) -- this only flips its
   * visibility, it never deletes anything. No-op if the agent doesn't exist
   * or is already in the requested state.
   *
   * `markDirty` defaults to true (every existing caller is a genuine local
   * edit). Pass false only when APPLYING an already-decided external change
   * (agentStatePersistence.ts's sync, adopting a newer disk record) -- that's
   * not this window's edit, and marking it dirty would make the next
   * persist() wrongly prefer this window's now-stale copy over a third
   * window's later edit.
   */
  setArchived(id: number, archived: boolean, markDirty = true): void {
    const agent = this.agents.get(id);
    if (!agent || !!agent.archived === archived) return;
    agent.archived = archived;
    agent.archivedAt = archived ? Date.now() : undefined;
    if (markDirty) this.markDirty(id);
    this.emitter.emit(archived ? 'agentArchived' : 'agentUnarchived', id, agent);
  }

  /** Mark an agent's identity/lifecycle fields as intentionally changed by
   *  THIS window -- advances its updatedAt logical clock on the next
   *  persist(). Call before persist() from any mutation the cross-window
   *  merge (agentStatePersistence.ts) must treat as "this window's edit
   *  wins": label/provider/seat changes, archive/unarchive, a new agent's
   *  identity resolving (placeholder reconciliation). A brand-new agent
   *  doesn't need this -- absent from every other window's last-known disk
   *  snapshot, it's included by the merge regardless of its clock. */
  markDirty(id: number): void {
    this.dirty.add(id);
  }

  // ── Broadcast (replaces direct webview.postMessage in server/) ─

  broadcast(message: Record<string, unknown>): void {
    debugLogBroadcast(message);
    this.emitter.emit('broadcast', message);
  }

  // ── Lifecycle ───────────────────────────────────────────────

  dispose(): void {
    this.emitter.removeAllListeners();
  }

  // ── Persistence ─────────────────────────────────────────────

  persist(): void {
    if (!this.adapter) {
      return;
    }
    // Build this window's view first, tracking which ids it just marked
    // dirty (a hard override in the merge below, not just a timestamp edge).
    const local = new Map<number, PersistedAgent>();
    const dirtyThisTick = new Set<number>();
    for (const agent of this.agents.values()) {
      // Background-spawn children are derived state: the 1s scan re-materializes
      // them from sidecars after a restore. Persisting them would resurrect
      // immortal characters whose completion signal never comes.
      if (agent.spawnToolUseId) continue;
      // Only a dirty id gets a fresh clock -- an agent this window is merely
      // mirroring (synced in from another window, see agentStatePersistence.ts)
      // must never look newer than the window that actually owns it just
      // because this window's persist() happened to run.
      if (this.dirty.delete(agent.id)) {
        agent.updatedAt = Date.now();
        dirtyThisTick.add(agent.id);
      }
      local.set(agent.id, {
        id: agent.id,
        sessionId: agent.sessionId,
        terminalName: agent.terminalRef?.name ?? '',
        isExternal: agent.isExternal || undefined,
        jsonlFile: agent.jsonlFile,
        workingDirectory: agent.workingDirectory,
        projectDir: agent.projectDir,
        folderName: agent.folderName,
        providerId: agent.providerId,
        label: agent.label,
        teamName: agent.teamName,
        agentName: agent.agentName,
        isTeamLead: agent.isTeamLead,
        leadAgentId: agent.leadAgentId,
        teamUsesTmux: agent.teamUsesTmux,
        backgroundAgentToolIds:
          agent.backgroundAgentToolIds.size > 0 ? [...agent.backgroundAgentToolIds] : undefined,
        palette: agent.palette,
        hueShift: agent.hueShift,
        archived: agent.archived || undefined,
        archivedAt: agent.archivedAt,
        updatedAt: agent.updatedAt,
      });
    }

    // Merge against the last known disk state instead of blindly overwriting
    // from the local Map -- the actual cross-window data-loss fix. Before
    // cross-window sync existed, EVERY persist() reconstructed the file's
    // entire agent array from whatever this window's Map happened to hold,
    // silently erasing any agent this window never loaded (e.g. one another
    // VS Code window owns and this window hasn't synced in yet). Three cases:
    //   - id only local (new here)              -> keep local
    //   - id only on disk (never delete)         -> keep disk, verbatim
    //   - id in both                             -> newer updatedAt wins,
    //     unless local was just marked dirty THIS tick (an explicit local
    //     edit always wins outright, even over a technically-newer disk
    //     clock -- protects against clock skew between machines/processes).
    // A narrow, accepted race: when disk wins here, only the WRITTEN file
    // reflects it -- this window's in-memory AgentState keeps its own fields
    // until the next read-side sync tick (agentStatePersistence.ts) catches
    // up and applies them for real. Reconciling fields is that watcher's job,
    // not persist()'s; this merge only ever protects what gets written.
    const merged: PersistedAgent[] = [];
    for (const [id, localAgent] of local) {
      const disk = this.lastDiskSnapshot.get(id);
      const localWins = !disk || dirtyThisTick.has(id) || (localAgent.updatedAt ?? 0) >= (disk.updatedAt ?? 0);
      merged.push(localWins ? localAgent : disk);
    }
    for (const [id, disk] of this.lastDiskSnapshot) {
      if (!local.has(id) && !this.pendingDeletes.has(id)) merged.push(disk);
    }
    this.pendingDeletes.clear();

    this.adapter.saveAgents(merged);
    this.lastDiskSnapshot = new Map(merged.map((a) => [a.id, a]));
    this.onPersisted?.();
  }

  loadPersistedAgents(): PersistedAgent[] {
    return this.adapter?.loadAgents() ?? [];
  }
}
