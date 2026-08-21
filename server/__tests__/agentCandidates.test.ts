import { afterEach, describe, expect, it, vi } from 'vitest';

import { accept, dismiss, dropForSession, list, propose, resetAllCandidates } from '../src/agentCandidates.js';
import { DISMISSED_COOLDOWN_MS } from '../src/constants.js';

describe('agentCandidates', () => {
  afterEach(() => {
    resetAllCandidates();
    vi.useRealTimers();
  });

  it('propose() creates a candidate with a generated id and detectedAt', () => {
    const candidate = propose({ providerId: 'claude', sessionId: 'sess-1', transcriptPath: '/a.jsonl' });
    expect(candidate).toBeDefined();
    expect(candidate!.id).toBeTruthy();
    expect(candidate!.sessionId).toBe('sess-1');
    expect(candidate!.detectedAt).toBeGreaterThan(0);
    expect(list()).toEqual([candidate]);
  });

  it('propose() is idempotent by sessionId -- a second proposal for the same session returns the existing candidate', () => {
    const first = propose({ providerId: 'claude', sessionId: 'sess-1', transcriptPath: '/a.jsonl' });
    const second = propose({ providerId: 'claude', sessionId: 'sess-1', transcriptPath: '/a.jsonl' });
    expect(second).toEqual(first);
    expect(list()).toHaveLength(1);
  });

  it('propose() is idempotent by transcriptPath when sessionId differs but the file is the same', () => {
    const first = propose({ providerId: 'claude', sessionId: 'sess-1', transcriptPath: '/a.jsonl' });
    // Same transcriptPath, different (freshly-read) sessionId -- still one candidate.
    const second = propose({ providerId: 'claude', sessionId: 'sess-1-reread', transcriptPath: '/a.jsonl' });
    expect(second!.id).toBe(first!.id);
    expect(list()).toHaveLength(1);
  });

  it('propose() with neither sessionId-collision nor transcriptPath-collision creates a separate candidate', () => {
    propose({ providerId: 'claude', sessionId: 'sess-1', transcriptPath: '/a.jsonl' });
    propose({ providerId: 'codex', sessionId: 'sess-2', transcriptPath: '/b.jsonl' });
    expect(list()).toHaveLength(2);
  });

  it('accept() removes the candidate and returns its data', () => {
    const candidate = propose({ providerId: 'claude', sessionId: 'sess-1', transcriptPath: '/a.jsonl' })!;
    const accepted = accept(candidate.id);
    expect(accepted).toEqual(candidate);
    expect(list()).toHaveLength(0);
  });

  it('accept() returns undefined for an unknown id (already decided, or stale)', () => {
    expect(accept('does-not-exist')).toBeUndefined();
  });

  it('dismiss() removes the candidate', () => {
    const candidate = propose({ providerId: 'claude', sessionId: 'sess-1', transcriptPath: '/a.jsonl' })!;
    dismiss(candidate.id);
    expect(list()).toHaveLength(0);
  });

  it('dismiss() is a no-op for an unknown id', () => {
    expect(() => dismiss('does-not-exist')).not.toThrow();
  });

  it('dismiss() starts a cooldown that suppresses re-proposing the same session', () => {
    const candidate = propose({ providerId: 'claude', sessionId: 'sess-1', transcriptPath: '/a.jsonl' })!;
    dismiss(candidate.id);

    const reproposed = propose({ providerId: 'claude', sessionId: 'sess-1', transcriptPath: '/a.jsonl' });
    expect(reproposed).toBeUndefined();
    expect(list()).toHaveLength(0);
  });

  it('the dismiss cooldown expires after DISMISSED_COOLDOWN_MS, allowing the session to be proposed again', () => {
    vi.useFakeTimers();
    const candidate = propose({ providerId: 'claude', sessionId: 'sess-1', transcriptPath: '/a.jsonl' })!;
    dismiss(candidate.id);

    vi.advanceTimersByTime(DISMISSED_COOLDOWN_MS + 1);

    const reproposed = propose({ providerId: 'claude', sessionId: 'sess-1', transcriptPath: '/a.jsonl' });
    expect(reproposed).toBeDefined();
    expect(reproposed!.id).not.toBe(candidate.id); // a fresh candidate, not the dismissed one
    expect(list()).toHaveLength(1);
  });

  it('dropForSession() removes a candidate silently, with no cooldown (unlike dismiss)', () => {
    const candidate = propose({ providerId: 'claude', sessionId: 'sess-1', transcriptPath: '/a.jsonl' })!;
    dropForSession('sess-1');
    expect(list()).toHaveLength(0);

    // No cooldown -- the exact same session can be proposed again right away
    // (SessionEnd arriving before a decision is transient, not a user "no").
    const reproposed = propose({ providerId: 'claude', sessionId: 'sess-1', transcriptPath: '/a.jsonl' });
    expect(reproposed).toBeDefined();
    expect(reproposed!.id).not.toBe(candidate.id);
  });

  it('dropForSession() is a no-op when no candidate matches that session', () => {
    expect(() => dropForSession('never-proposed')).not.toThrow();
    expect(list()).toHaveLength(0);
  });

  it('list() returns candidates oldest first', () => {
    vi.useFakeTimers();
    const first = propose({ providerId: 'claude', sessionId: 'sess-1', transcriptPath: '/a.jsonl' })!;
    vi.advanceTimersByTime(10);
    const second = propose({ providerId: 'claude', sessionId: 'sess-2', transcriptPath: '/b.jsonl' })!;
    expect(list().map((c) => c.id)).toEqual([first.id, second.id]);
  });
});
