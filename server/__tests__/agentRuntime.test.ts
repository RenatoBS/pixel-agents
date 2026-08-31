import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HookProvider } from '../../core/src/provider.js';
import { list as listCandidates, resetAllCandidates } from '../src/agentCandidates.js';
import { AgentRuntime } from '../src/agentRuntime.js';
import { AgentStateStore } from '../src/agentStateStore.js';
import {
  TRANSCRIPT_PATH_RETRY_DELAY_MS,
  TRANSCRIPT_PATH_RETRY_MAX_ATTEMPTS,
} from '../src/constants.js';
import { claudeProvider } from '../src/providers/hook/claude/claude.js';
import { codexProvider } from '../src/providers/hook/codex/codex.js';
import type { AgentState } from '../src/types.js';

/**
 * D5 gate (tier-3 multi-server hook fan-out plan): the hook script now
 * broadcasts every event to every live server (server/src/providers/hook/
 * claude/hooks/claude-hook.ts), so a server must never adopt a session it
 * doesn't own just because it received the event. HookEventHandler's own
 * isTrackedSession only gates debug logging (hookEventHandler.ts:173-174);
 * the actual gate is one hop downstream, in AgentRuntime's
 * onExternalSessionDetected callback (agentRuntime.ts:96-101), which drops
 * the session unless its project dir was scanned by this instance
 * (isTrackedProjectDir) or watchAllSessions is on. These tests exercise
 * that real callback end-to-end via handleHookEvent, not a mock.
 */
describe('AgentRuntime -- D5 foreign-session gate', () => {
  let runtime: AgentRuntime;
  let store: AgentStateStore;

  afterEach(() => {
    // Clears the project-scan interval and any polling timer from adoption.
    runtime?.dispose();
    resetAllCandidates();
  });

  /** A directory guaranteed untracked by any other test in this file or
   *  process (isTrackedProjectDir's backing Set is module-level and only
   *  ever grows -- see fileWatcher.ts -- so uniqueness is what keeps tests
   *  from leaking into each other). */
  function untrackedDir(): string {
    return path.join(os.tmpdir(), `pxl-d5-test-${crypto.randomUUID()}`);
  }

  function fireSessionStartThenStop(sessionId: string, cwd: string): void {
    runtime.handleHookEvent('claude', {
      hook_event_name: 'SessionStart',
      session_id: sessionId,
      source: 'startup',
      cwd,
    });
    runtime.handleHookEvent('claude', {
      hook_event_name: 'Stop',
      session_id: sessionId,
    });
  }

  it('drops a foreign session (unowned dir, watchAllSessions off): no agent created, no candidate proposed', () => {
    store = new AgentStateStore();
    runtime = new AgentRuntime(store, new Map([[claudeProvider.id, claudeProvider]]));
    // watchAllSessions defaults to false; this dir was never scanned/owned
    // by this instance -- exactly the "other server's session" scenario
    // fan-out introduces.
    fireSessionStartThenStop('d5-foreign-off', untrackedDir());
    expect(store.size).toBe(0);
    expect(listCandidates()).toHaveLength(0);
  });

  it('proposes a foreign session as a candidate (not an agent) when watchAllSessions is on', () => {
    store = new AgentStateStore();
    runtime = new AgentRuntime(store, new Map([[claudeProvider.id, claudeProvider]]));
    runtime.watchAllSessions.current = true;
    fireSessionStartThenStop('d5-foreign-on', untrackedDir());
    expect(store.size).toBe(0);
    expect(listCandidates().some((c) => c.sessionId === 'd5-foreign-on')).toBe(true);
  });

  it('proposes a session under a project dir this instance has scanned as a candidate, even with watchAllSessions off', () => {
    store = new AgentStateStore();
    runtime = new AgentRuntime(store, new Map([[claudeProvider.id, claudeProvider]]));
    const dir = untrackedDir();
    // Real callers (cli.ts, PixelAgentsViewProvider.ts) never pass the raw
    // workspace cwd to startProjectScan -- they resolve it through the
    // provider first, since onExternalSessionDetected re-derives the same
    // provider-resolved path from the hook's `cwd` field to compare against
    // (see the multi-provider getSessionDirs comment in agentRuntime.ts).
    runtime.startProjectScan(claudeProvider.getSessionDirs?.(dir)?.[0] ?? dir);
    fireSessionStartThenStop('d5-tracked-dir', dir);
    expect(store.size).toBe(0);
    expect(listCandidates().some((c) => c.sessionId === 'd5-tracked-dir')).toBe(true);
  });
});

/**
 * Regression coverage for the actual root cause behind "Codex adopts sessions
 * from unrelated projects": codexProvider.getSessionDirs() ignores its cwd
 * argument and always returns the same date-partitioned directory
 * (~/.codex/sessions/<today|yesterday>, sessionDirsAreWorkspaceScoped: false).
 * Once ANY Codex session has been scanned once, isTrackedProjectDir(sharedDateDir)
 * is permanently true for the rest of the process -- so the D5 gate above
 * ("adopts a session under a project dir this instance has scanned") would
 * incorrectly let EVERY Codex session on the machine through, not just ones
 * from a workspace this instance actually has open. onExternalSessionDetected
 * must fall back to isTrackedWorkspacePath(cwd) for such providers instead.
 */
describe('AgentRuntime -- workspace-scoped tracking for date-partitioned providers (Codex)', () => {
  let runtime: AgentRuntime;
  let store: AgentStateStore;

  afterEach(() => {
    runtime?.dispose();
    resetAllCandidates();
  });

  function untrackedDir(): string {
    return path.join(os.tmpdir(), `pxl-codex-workspace-test-${crypto.randomUUID()}`);
  }

  function fireCodexSessionStartThenStop(sessionId: string, cwd: string): void {
    runtime.handleHookEvent('codex', {
      hook_event_name: 'SessionStart',
      session_id: sessionId,
      source: 'startup',
      cwd,
    });
    runtime.handleHookEvent('codex', {
      hook_event_name: 'Stop',
      session_id: sessionId,
    });
  }

  it('does not adopt a Codex session from an untracked workspace, even though the shared date dir is already tracked', () => {
    store = new AgentStateStore();
    runtime = new AgentRuntime(store, new Map([[codexProvider.id, codexProvider]]));
    // Simulate a PRIOR Codex session from some other, unrelated workspace
    // already having registered the shared date directory as tracked -- this
    // is exactly what happens today the moment any Codex agent is launched
    // or scanned once (ensureProjectScan adds getSessionDirs()'s result to
    // trackedProjectDirs regardless of which workspace it came from).
    const sharedDateDir = codexProvider.getSessionDirs?.('')?.[0];
    expect(sharedDateDir).toBeDefined();
    runtime.startProjectScan(sharedDateDir!, undefined, codexProvider.id);

    // A brand new Codex session from a workspace this instance never opened.
    fireCodexSessionStartThenStop('codex-unrelated-workspace', untrackedDir());
    expect(store.size).toBe(0);
    expect(listCandidates()).toHaveLength(0);
  });

  it('proposes a candidate for a Codex session whose cwd is a workspace this instance has tracked', () => {
    store = new AgentStateStore();
    runtime = new AgentRuntime(store, new Map([[codexProvider.id, codexProvider]]));
    const sharedDateDir = codexProvider.getSessionDirs?.('')?.[0];
    runtime.startProjectScan(sharedDateDir!, undefined, codexProvider.id);

    const dir = untrackedDir();
    runtime.trackWorkspacePath(dir);
    fireCodexSessionStartThenStop('codex-tracked-workspace', dir);
    expect(store.size).toBe(0);
    expect(listCandidates().some((c) => c.sessionId === 'codex-tracked-workspace')).toBe(true);
  });

  it('still proposes a candidate for any Codex session when watchAllSessions is on (unchanged behavior)', () => {
    store = new AgentStateStore();
    runtime = new AgentRuntime(store, new Map([[codexProvider.id, codexProvider]]));
    runtime.watchAllSessions.current = true;
    fireCodexSessionStartThenStop('codex-watch-all', untrackedDir());
    expect(store.size).toBe(0);
    expect(listCandidates().some((c) => c.sessionId === 'codex-watch-all')).toBe(true);
  });
});

/**
 * Regression coverage for the bug reported as "Cursor Summary/History always
 * say no transcript found": Cursor and Codex don't ship transcript_path on
 * SessionStart (HookProvider.resolveTranscriptPath resolves it from the known
 * on-disk layout instead), and the CLI writes that file lazily -- it can still
 * not exist the instant the hook fires. Previously, a failed first attempt
 * permanently stranded the agent in hooks-only mode (jsonlFile: ''), which is
 * exactly what buildAgentSummaryMarkdown / buildAgentTranscriptMarkdown read
 * to decide there's "no conversation transcript found yet". AgentRuntime
 * retries resolveTranscriptPath a bounded number of times -- but only for a
 * Launch placeholder being reconciled (see reconcilePendingLaunchFromHook):
 * since the candidate-confirmation flow (agentCandidates.ts) replaced direct
 * adoption for genuine external-session detections, there's no agent to
 * retry-attach a transcript to for those anymore -- the candidate is simply
 * proposed with transcriptPath left unresolved (covered by the second test
 * below), and acceptCandidate() -- wired in a later slice of this session --
 * still has no equivalent retry: accepting such a candidate lands the agent
 * in hooks-only mode with no automatic upgrade if the file appears later.
 */
describe('AgentRuntime -- transcript path retry (lazy CLI-written transcript file)', () => {
  let runtime: AgentRuntime;
  let store: AgentStateStore;
  let tmpRoot: string;

  afterEach(() => {
    runtime?.dispose();
    vi.useRealTimers();
    resetAllCandidates();
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function makeLazyProvider(transcriptPath: string): HookProvider {
    // Reuses claudeProvider's normalizeHookEvent (same raw SessionStart/Stop
    // shape) and swaps in a resolveTranscriptPath that only "sees" the file
    // once it actually exists on disk -- exactly the race being tested.
    return {
      ...claudeProvider,
      id: 'lazy-cli',
      resolveTranscriptPath: () => (fs.existsSync(transcriptPath) ? transcriptPath : undefined),
    };
  }

  it('reconciling a Launch placeholder recovers jsonlFile once the transcript file appears, instead of staying hooks-only forever', () => {
    vi.useFakeTimers();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pxl-retry-test-'));
    const transcriptPath = path.join(tmpRoot, 'session.jsonl');
    const lazyProvider = makeLazyProvider(transcriptPath);

    store = new AgentStateStore();
    runtime = new AgentRuntime(store, new Map([[lazyProvider.id, lazyProvider]]));
    // Real Launches track their own project dir synchronously before the CLI
    // process can possibly fire a hook (launchNewTerminal calls
    // ensureProjectScan right after creating the placeholder) -- reproduce
    // that here so the tracked-dir guard (checked before reconciliation, same
    // order as before the candidate-confirmation flow existed) doesn't block
    // this hook event from ever reaching reconcilePendingLaunchFromHook.
    runtime.startProjectScan(lazyProvider.getSessionDirs!(tmpRoot)[0], undefined, lazyProvider.id);

    // Seed a Launch placeholder, as launchNewTerminal does for providers that
    // generate their own session id (Cursor/Codex). This hook event completes
    // that Launch (reconcilePendingLaunchFromHook) -- not a detection -- so it
    // must still create/upgrade the agent immediately either way.
    store.set(1, {
      id: 1,
      sessionId: 'pending-lazy-cli-11111111-1111-1111-1111-111111111111',
      isExternal: false,
      hookDelivered: false,
      providerId: 'lazy-cli',
      jsonlFile: '',
      fileOffset: 0,
      lineBuffer: '',
      hooksOnly: true,
      projectDir: tmpRoot,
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
    } as AgentState);

    runtime.handleHookEvent('lazy-cli', {
      hook_event_name: 'SessionStart',
      session_id: 'lazy-sess-1',
      source: 'startup',
      cwd: tmpRoot,
    });
    runtime.handleHookEvent('lazy-cli', { hook_event_name: 'Stop', session_id: 'lazy-sess-1' });

    expect(store.size).toBe(1);
    const agent = store.get(1)!;
    expect(agent.sessionId).toBe('lazy-sess-1');
    expect(agent.jsonlFile).toBe('');
    expect(agent.hooksOnly).toBe(true);

    // The CLI finally writes its transcript a beat later.
    fs.writeFileSync(transcriptPath, '');
    vi.advanceTimersByTime(TRANSCRIPT_PATH_RETRY_DELAY_MS);

    expect(agent.jsonlFile).toBe(transcriptPath);
    expect(agent.hooksOnly).toBeUndefined();
  });

  it('notifies when a pending launch learns its real session id', () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pxl-reconcile-cb-'));
    const lazyProvider = makeLazyProvider(path.join(tmpRoot, 'session.jsonl'));
    store = new AgentStateStore();
    runtime = new AgentRuntime(store, new Map([[lazyProvider.id, lazyProvider]]));
    const onPendingLaunchReconciled = vi.fn();
    runtime.setLifecycleCallbacks({ onPendingLaunchReconciled });
    runtime.startProjectScan(lazyProvider.getSessionDirs!(tmpRoot)[0], undefined, lazyProvider.id);

    store.set(1, {
      id: 1,
      sessionId: 'pending-lazy-cli-11111111-1111-1111-1111-111111111111',
      isExternal: false,
      hookDelivered: false,
      providerId: 'lazy-cli',
      jsonlFile: '',
      fileOffset: 0,
      lineBuffer: '',
      hooksOnly: true,
      projectDir: tmpRoot,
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
    } as AgentState);

    runtime.handleHookEvent('lazy-cli', {
      hook_event_name: 'SessionStart',
      session_id: 'lazy-sess-ready',
      source: 'startup',
      cwd: tmpRoot,
    });
    runtime.handleHookEvent('lazy-cli', {
      hook_event_name: 'Stop',
      session_id: 'lazy-sess-ready',
    });

    expect(onPendingLaunchReconciled).toHaveBeenCalledTimes(1);
    expect(onPendingLaunchReconciled.mock.calls[0][0].sessionId).toBe('lazy-sess-ready');
  });

  it('a genuine detection (no Launch placeholder) proposes a candidate with the transcript unresolved, rather than creating an agent to retry', () => {
    vi.useFakeTimers();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pxl-retry-test-'));
    const transcriptPath = path.join(tmpRoot, 'never-written.jsonl');
    const lazyProvider = makeLazyProvider(transcriptPath);

    store = new AgentStateStore();
    runtime = new AgentRuntime(store, new Map([[lazyProvider.id, lazyProvider]]));
    runtime.watchAllSessions.current = true;

    runtime.handleHookEvent('lazy-cli', {
      hook_event_name: 'SessionStart',
      session_id: 'lazy-sess-2',
      source: 'startup',
      cwd: tmpRoot,
    });
    runtime.handleHookEvent('lazy-cli', { hook_event_name: 'Stop', session_id: 'lazy-sess-2' });

    expect(store.size).toBe(0);
    const candidates = listCandidates();
    expect(candidates).toHaveLength(1);
    expect(candidates[0].sessionId).toBe('lazy-sess-2');
    expect(candidates[0].transcriptPath).toBeUndefined();

    // Even writing the file and letting time pass doesn't retry anything --
    // there is no retry timer for a mere candidate in this slice.
    fs.writeFileSync(transcriptPath, '');
    vi.advanceTimersByTime(TRANSCRIPT_PATH_RETRY_DELAY_MS * (TRANSCRIPT_PATH_RETRY_MAX_ATTEMPTS + 2));
    expect(store.size).toBe(0);
    expect(listCandidates()[0].transcriptPath).toBeUndefined();
  });
});

/**
 * The UI slice this session's plan deferred: acceptCandidate/dismissCandidate
 * (server/src/agentRuntime.ts) are what the acceptAgentCandidate/
 * dismissAgentCandidate client messages call into, and propose() broadcasting
 * agentCandidateDetected is what lets a connected client learn about a
 * candidate without polling. These tests exercise all three end-to-end via
 * handleHookEvent, the same way the D5 gate tests above do.
 */
describe('AgentRuntime -- candidate accept/dismiss + broadcasts', () => {
  let runtime: AgentRuntime;
  let store: AgentStateStore;
  let broadcasts: Record<string, unknown>[];

  afterEach(() => {
    runtime?.dispose();
    resetAllCandidates();
  });

  function untrackedDir(): string {
    return path.join(os.tmpdir(), `pxl-accept-test-${crypto.randomUUID()}`);
  }

  function setUp(): void {
    store = new AgentStateStore();
    broadcasts = [];
    store.on('broadcast', (m) => broadcasts.push(m as Record<string, unknown>));
    runtime = new AgentRuntime(store, new Map([[claudeProvider.id, claudeProvider]]));
    runtime.watchAllSessions.current = true;
  }

  function proposeViaHook(sessionId: string, cwd: string): void {
    runtime.handleHookEvent('claude', {
      hook_event_name: 'SessionStart',
      session_id: sessionId,
      source: 'startup',
      cwd,
    });
    runtime.handleHookEvent('claude', { hook_event_name: 'Stop', session_id: sessionId });
  }

  it('broadcasts agentCandidateDetected with the fields a client needs to render it', () => {
    setUp();
    const dir = untrackedDir();
    proposeViaHook('detect-broadcast-sess', dir);

    const candidate = listCandidates().find((c) => c.sessionId === 'detect-broadcast-sess')!;
    expect(candidate).toBeDefined();
    const detected = broadcasts.find((m) => m.type === 'agentCandidateDetected');
    expect(detected).toEqual({
      type: 'agentCandidateDetected',
      candidateId: candidate.id,
      providerId: 'claude',
      folderName: path.basename(dir),
      detectedAt: candidate.detectedAt,
    });
  });

  it('acceptCandidate performs the real adoption: candidate is consumed, a matching AgentState appears in the store', () => {
    setUp();
    const dir = untrackedDir();
    proposeViaHook('accept-sess', dir);
    const candidate = listCandidates().find((c) => c.sessionId === 'accept-sess')!;

    runtime.acceptCandidate(candidate.id);

    expect(listCandidates()).toHaveLength(0);
    expect(store.size).toBe(1);
    const agent = [...store.values()][0];
    expect(agent.sessionId).toBe('accept-sess');
    expect(agent.isExternal).toBe(true);
    // Every client showing a Discovered Sessions list needs to drop it too,
    // same as a rejection -- accept isn't "still pending" from their view.
    expect(broadcasts).toContainEqual({ type: 'agentCandidateDismissed', candidateId: candidate.id });
  });

  it('acceptCandidate is a no-op for an unknown id', () => {
    setUp();
    runtime.acceptCandidate('does-not-exist');
    expect(store.size).toBe(0);
  });

  it('dismissCandidate removes the candidate and broadcasts agentCandidateDismissed', () => {
    setUp();
    const dir = untrackedDir();
    proposeViaHook('dismiss-sess', dir);
    const candidate = listCandidates().find((c) => c.sessionId === 'dismiss-sess')!;
    broadcasts.length = 0; // only care about the dismiss broadcast from here

    runtime.dismissCandidate(candidate.id);

    expect(listCandidates()).toHaveLength(0);
    expect(broadcasts).toEqual([{ type: 'agentCandidateDismissed', candidateId: candidate.id }]);
  });

  it('dismissCandidate is a no-op (no broadcast) for an unknown id', () => {
    setUp();
    runtime.dismissCandidate('does-not-exist');
    expect(broadcasts).toHaveLength(0);
  });
});
