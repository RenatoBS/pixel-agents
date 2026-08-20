import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HookProvider } from '../../core/src/provider.js';
import { AgentRuntime } from '../src/agentRuntime.js';
import { AgentStateStore } from '../src/agentStateStore.js';
import {
  TRANSCRIPT_PATH_RETRY_DELAY_MS,
  TRANSCRIPT_PATH_RETRY_MAX_ATTEMPTS,
} from '../src/constants.js';
import { claudeProvider } from '../src/providers/hook/claude/claude.js';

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

  it('drops a foreign session (unowned dir, watchAllSessions off): no agent created', () => {
    store = new AgentStateStore();
    runtime = new AgentRuntime(store, new Map([[claudeProvider.id, claudeProvider]]));
    // watchAllSessions defaults to false; this dir was never scanned/owned
    // by this instance -- exactly the "other server's session" scenario
    // fan-out introduces.
    fireSessionStartThenStop('d5-foreign-off', untrackedDir());
    expect(store.size).toBe(0);
  });

  it('adopts a foreign session when watchAllSessions is on', () => {
    store = new AgentStateStore();
    runtime = new AgentRuntime(store, new Map([[claudeProvider.id, claudeProvider]]));
    runtime.watchAllSessions.current = true;
    fireSessionStartThenStop('d5-foreign-on', untrackedDir());
    expect(store.size).toBe(1);
  });

  it('adopts a session under a project dir this instance has scanned, even with watchAllSessions off', () => {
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
    expect(store.size).toBe(1);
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
 * to decide there's "no conversation transcript found yet". AgentRuntime now
 * retries resolveTranscriptPath a bounded number of times.
 */
describe('AgentRuntime -- transcript path retry (lazy CLI-written transcript file)', () => {
  let runtime: AgentRuntime;
  let store: AgentStateStore;
  let tmpRoot: string;

  afterEach(() => {
    runtime?.dispose();
    vi.useRealTimers();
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

  it('recovers jsonlFile once the transcript file appears, instead of staying hooks-only forever', () => {
    vi.useFakeTimers();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pxl-retry-test-'));
    const transcriptPath = path.join(tmpRoot, 'session.jsonl');
    const lazyProvider = makeLazyProvider(transcriptPath);

    store = new AgentStateStore();
    runtime = new AgentRuntime(store, new Map([[lazyProvider.id, lazyProvider]]));
    runtime.watchAllSessions.current = true;

    runtime.handleHookEvent('lazy-cli', {
      hook_event_name: 'SessionStart',
      session_id: 'lazy-sess-1',
      source: 'startup',
      cwd: tmpRoot,
    });
    runtime.handleHookEvent('lazy-cli', { hook_event_name: 'Stop', session_id: 'lazy-sess-1' });

    expect(store.size).toBe(1);
    const agent = [...store.values()][0];
    expect(agent.jsonlFile).toBe('');
    expect(agent.hooksOnly).toBe(true);

    // The CLI finally writes its transcript a beat later.
    fs.writeFileSync(transcriptPath, '');
    vi.advanceTimersByTime(TRANSCRIPT_PATH_RETRY_DELAY_MS);

    expect(agent.jsonlFile).toBe(transcriptPath);
    expect(agent.hooksOnly).toBeUndefined();
  });

  it('gives up after the max attempts when the transcript file never appears', () => {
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

    const agent = [...store.values()][0];
    vi.advanceTimersByTime(TRANSCRIPT_PATH_RETRY_DELAY_MS * (TRANSCRIPT_PATH_RETRY_MAX_ATTEMPTS + 2));

    expect(agent.jsonlFile).toBe('');
    expect(agent.hooksOnly).toBe(true);
  });
});
