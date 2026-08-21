/**
 * Registry of sessions Pixel Agents has detected (via hook or scan) but that
 * have NOT been confirmed by the user yet. Candidates are what replaced
 * automatic external-session adoption: nothing is created in
 * AgentStateStore for a session Pixel Agents didn't launch until the user
 * explicitly accepts its candidate.
 *
 * This module owns candidate bookkeeping only -- it has no knowledge of
 * AgentStateStore or the real adoption logic (adoptExternalSessionFromHook/
 * a future direct-scan equivalent in fileWatcher.ts). The caller that
 * accepts a candidate is responsible for performing the real adoption using
 * the fields returned by accept().
 *
 * Sub-agents and teammates never go through here: they're discovered from a
 * LEAD already being tracked (scanForTeammateFiles/scanForBackgroundAgentFiles
 * in fileWatcher.ts), not "detected" from nothing, so they stay automatic
 * and ephemeral -- see CONTEXT.md's Sub-agent/Teammate entries.
 */
import * as crypto from 'crypto';

import { DISMISSED_COOLDOWN_MS } from './constants.js';

export interface AgentCandidate {
  id: string;
  // Optional, not required: scanExternalDir's providerId param is itself
  // optional (AgentState.providerId is too -- some adoption paths never had
  // a resolved provider), so a candidate can legitimately not know it yet.
  providerId?: string;
  sessionId: string;
  transcriptPath?: string;
  cwd?: string;
  folderName?: string;
  detectedAt: number;
}

const candidates = new Map<string, AgentCandidate>();

/** Sessions the user just dismissed a candidate for -- suppresses
 *  re-proposing while a scanner keeps rediscovering the same still-active
 *  session. Keyed the same way as dedup below. Tracked separately from
 *  DismissalTracker (server/src/dismissalTracker.ts): that one is keyed
 *  strictly by transcript file path, and hooks-only candidates have none. */
const dismissedKeys = new Map<string, number>();

/** Dedup/cooldown key: prefer sessionId (always known for hook-path
 *  candidates and for scan-path candidates once the transcript's session id
 *  is read), fall back to transcriptPath. Undefined only if a caller somehow
 *  has neither, which never happens in practice today. */
function candidateKey(sessionId: string | undefined, transcriptPath: string | undefined): string | undefined {
  return sessionId || transcriptPath;
}

function isCoolingDown(key: string): boolean {
  const at = dismissedKeys.get(key);
  if (at === undefined) return false;
  if (Date.now() - at < DISMISSED_COOLDOWN_MS) return true;
  dismissedKeys.delete(key); // expired -- clean up and allow proposing again
  return false;
}

/**
 * Propose a newly-detected session as a candidate awaiting user confirmation.
 * Idempotent: a session already proposed (matched by sessionId or
 * transcriptPath) returns the existing candidate rather than creating a
 * duplicate -- callers (onExternalSessionDetected, scanExternalDir,
 * scanGlobalProjectDirs) see the same still-undecided session again on every
 * scan tick. Returns undefined if the session is within its post-dismiss
 * cooldown window (the user just said no to this exact session) -- callers
 * must treat that the same as "not adopted", not retry differently.
 */
export function propose(candidate: Omit<AgentCandidate, 'id' | 'detectedAt'>): AgentCandidate | undefined {
  const key = candidateKey(candidate.sessionId, candidate.transcriptPath);
  if (key && isCoolingDown(key)) return undefined;
  // Match on EITHER sessionId or transcriptPath independently, not a single
  // combined key -- a scanner re-reading the same file can in principle parse
  // a slightly different sessionId across ticks (e.g. content still being
  // written), and that must still land on the same candidate rather than
  // spawning a second one for the same file.
  for (const existing of candidates.values()) {
    if (existing.sessionId === candidate.sessionId) return existing;
    if (candidate.transcriptPath && existing.transcriptPath === candidate.transcriptPath) return existing;
  }
  const proposed: AgentCandidate = { ...candidate, id: crypto.randomUUID(), detectedAt: Date.now() };
  candidates.set(proposed.id, proposed);
  return proposed;
}

/**
 * Accept a candidate: removes it from the pending list and returns its
 * data for the caller to perform the real adoption with. Returns undefined
 * if the id is unknown (already accepted/dismissed/dropped).
 */
export function accept(candidateId: string): AgentCandidate | undefined {
  const candidate = candidates.get(candidateId);
  if (!candidate) return undefined;
  candidates.delete(candidateId);
  return candidate;
}

/** Dismiss a candidate by user choice: removes it and starts a cooldown so
 *  the same session isn't immediately re-proposed by the next scan tick. */
export function dismiss(candidateId: string): void {
  const candidate = candidates.get(candidateId);
  if (!candidate) return;
  candidates.delete(candidateId);
  const key = candidateKey(candidate.sessionId, candidate.transcriptPath);
  if (key) dismissedKeys.set(key, Date.now());
}

/** Drop a candidate because its session ended before the user decided --
 *  removes it silently, no cooldown (the session is gone either way; a
 *  future session reusing the same id/path is a different session in
 *  practice). Mirrors the transient-session filtering SessionRouter already
 *  does one layer below for pending (not-yet-a-candidate) sessions. Returns
 *  the ids removed (usually 0 or 1) so the caller can broadcast
 *  agentCandidateDismissed for each. */
export function dropForSession(sessionId: string): string[] {
  const removed: string[] = [];
  for (const [id, candidate] of candidates) {
    if (candidate.sessionId === sessionId) {
      candidates.delete(id);
      removed.push(id);
    }
  }
  return removed;
}

/** All candidates currently awaiting a decision, oldest first. */
export function list(): AgentCandidate[] {
  return [...candidates.values()].sort((a, b) => a.detectedAt - b.detectedAt);
}

/** Wire-shape summary for the agentCandidates/agentCandidateDetected broadcast --
 *  intentionally drops sessionId/transcriptPath/cwd (local paths/ids the client
 *  has no use for and shouldn't need). */
export interface AgentCandidateSummary {
  candidateId: string;
  providerId?: string;
  folderName?: string;
  detectedAt: number;
}

export function toSummary(candidate: AgentCandidate): AgentCandidateSummary {
  return {
    candidateId: candidate.id,
    providerId: candidate.providerId,
    folderName: candidate.folderName,
    detectedAt: candidate.detectedAt,
  };
}

/** Test-only: clears all in-memory candidate state. */
export function resetAllCandidates(): void {
  candidates.clear();
  dismissedKeys.clear();
}
