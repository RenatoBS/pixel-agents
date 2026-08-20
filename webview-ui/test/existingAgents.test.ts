/**
 * Unit tests for the pure `reconcileExistingAgents` decision (issue #334).
 *
 * A restored agent must become a character regardless of whether the
 * `existingAgents` message arrives before or after `layoutLoaded`:
 *   - layout NOT ready → buffer (flushed later by layoutLoaded)
 *   - layout ready     → add immediately (else the agent is stranded, because no
 *                        further layoutLoaded arrives to flush the buffer)
 *
 * Extracted from useExtensionMessages so it is testable without React, mirroring
 * officeCanvasCursor.test.ts (the deliberate e2e-over-unit policy forbids unit
 * tests against the React message handler itself).
 *
 * Run with: npm test
 */

import assert from 'node:assert/strict';

import { test } from 'vitest';

import type {
  ExistingAgentMeta,
  ExistingAgentsOffice,
  PendingAgent,
} from '../src/office/engine/existingAgents.js';
import { reconcileExistingAgents } from '../src/office/engine/existingAgents.js';

// ── Helpers ────────────────────────────────────────────────────

interface AddAgentCall {
  id: number;
  palette?: number;
  hueShift?: number;
  seatId?: string;
  skipSpawnEffect?: boolean;
  folderName?: string;
  providerId?: string;
}

/** A fake office that records addAgent calls, mirroring how officeCanvasCursor
 *  tests inject closures instead of constructing a real OfficeState. */
function fakeOffice(
  existing: number[] = [],
): ExistingAgentsOffice & {
  calls: AddAgentCall[];
  headless: number[];
  terminalAvailability: number[];
  appearances: Array<[number, number, number]>;
  labels: Array<[number, string | undefined]>;
} {
  const ids = new Set(existing);
  const calls: AddAgentCall[] = [];
  const headless: number[] = [];
  const terminalAvailability: number[] = [];
  const appearances: Array<[number, number, number]> = [];
  const labels: Array<[number, string | undefined]> = [];
  return {
    calls,
    headless,
    terminalAvailability,
    appearances,
    labels,
    characters: { has: (id: number) => ids.has(id) },
    addAgent: (
      id,
      palette,
      hueShift,
      seatId,
      skipSpawnEffect,
      folderName,
      _nearAgentId,
      providerId,
    ) => {
      ids.add(id);
      calls.push({ id, palette, hueShift, seatId, skipSpawnEffect, folderName, providerId });
    },
    setHeadless: (id, isHeadless) => {
      if (isHeadless) headless.push(id);
    },
    setTerminalAvailable: (id, available) => {
      if (available) terminalAvailability.push(id);
    },
    setAgentLabel: (id, label) => {
      labels.push([id, label]);
    },
    setCharacterAppearance: (id, palette, hueShift) => {
      appearances.push([id, palette, hueShift]);
    },
  };
}

// ── layout ready → add immediately (the #334 regression) ────────

test('layout ready: adds restored agents immediately with their seat metadata', () => {
  const os = fakeOffice();
  const pending: PendingAgent[] = [];
  const meta: Record<number, ExistingAgentMeta> = {
    5: { palette: 2, hueShift: 90, seatId: 'seat-a' },
  };
  const folderNames: Record<number, string> = { 5: 'alpha' };

  const addedDirectly = reconcileExistingAgents(os, [5], meta, folderNames, true, pending);

  assert.equal(addedDirectly, true);
  assert.equal(pending.length, 0, 'nothing should be buffered once the layout is ready');
  assert.deepEqual(os.calls, [
    // skipSpawnEffect must be true so restored agents don't replay the matrix effect.
    {
      id: 5,
      palette: 2,
      hueShift: 90,
      seatId: 'seat-a',
      skipSpawnEffect: true,
      folderName: 'alpha',
      providerId: undefined,
    },
  ]);
});

// ── layout not ready → buffer (preserved original behavior) ─────

test('layout not ready: buffers restored agents for the later layoutLoaded flush', () => {
  const os = fakeOffice();
  const pending: PendingAgent[] = [];
  const meta: Record<number, ExistingAgentMeta> = {
    5: { palette: 2, hueShift: 90, seatId: 'seat-a' },
  };
  const folderNames: Record<number, string> = { 5: 'alpha' };

  const addedDirectly = reconcileExistingAgents(os, [5], meta, folderNames, false, pending);

  assert.equal(addedDirectly, false);
  assert.equal(os.calls.length, 0, 'no agent should be added before the layout is ready');
  assert.deepEqual(pending, [
    {
      id: 5,
      palette: 2,
      hueShift: 90,
      seatId: 'seat-a',
      folderName: 'alpha',
      isHeadless: false,
      providerId: undefined,
      label: undefined,
    },
  ]);
});

// ── idempotence / dedup ─────────────────────────────────────────

test('layout ready: skips an agent that already exists and reports nothing added', () => {
  const os = fakeOffice([5]); // agent 5 already has a character
  const pending: PendingAgent[] = [];

  const addedDirectly = reconcileExistingAgents(os, [5], {}, {}, true, pending);

  assert.equal(addedDirectly, false);
  assert.equal(os.calls.length, 0);
  assert.equal(pending.length, 0);
});

test('layout ready: reconciles persisted name and appearance onto an existing character', () => {
  const os = fakeOffice([5]);
  const pending: PendingAgent[] = [];

  const addedDirectly = reconcileExistingAgents(
    os,
    [5],
    { 5: { palette: 4, hueShift: 120, seatId: 'seat-a' } },
    {},
    true,
    pending,
    {},
    {},
    { 5: 'Ada' },
  );

  assert.equal(addedDirectly, false);
  assert.deepEqual(os.appearances, [[5, 4, 120]]);
  assert.deepEqual(os.labels, [[5, 'Ada']]);
});

test('layout ready: a mixed roster adds only the missing agent', () => {
  const os = fakeOffice([5]);
  const pending: PendingAgent[] = [];

  const addedDirectly = reconcileExistingAgents(os, [5, 6], {}, {}, true, pending);

  assert.equal(addedDirectly, true);
  assert.deepEqual(
    os.calls.map((c) => c.id),
    [6],
  );
});

// ── headless flag (adopted agents, no terminal to focus) ────────

test('layout ready: marks restored headless agents and leaves the others alone', () => {
  const os = fakeOffice();
  const pending: PendingAgent[] = [];

  reconcileExistingAgents(os, [5, 6], {}, {}, true, pending, { 5: true });

  assert.deepEqual(os.headless, [5]);
});

test('layout not ready: the headless flag rides along on the buffered agent', () => {
  const os = fakeOffice();
  const pending: PendingAgent[] = [];

  reconcileExistingAgents(os, [5, 6], {}, {}, false, pending, { 5: true });

  assert.equal(os.headless.length, 0, 'nothing is marked before the layout flush');
  assert.deepEqual(
    pending.map((p) => [p.id, p.isHeadless]),
    [
      [5, true],
      [6, false],
    ],
  );
});

test('layout not ready: providerId rides along on the buffered agent', () => {
  const os = fakeOffice();
  const pending: PendingAgent[] = [];

  reconcileExistingAgents(os, [5, 6], {}, {}, false, pending, {}, { 5: 'cursor' });

  assert.deepEqual(
    pending.map((p) => [p.id, p.providerId]),
    [
      [5, 'cursor'],
      [6, undefined],
    ],
  );
});

test('layout not ready: user-assigned label rides along on the buffered agent', () => {
  const os = fakeOffice();
  const pending: PendingAgent[] = [];

  reconcileExistingAgents(os, [5, 6], {}, {}, false, pending, {}, {}, { 5: 'Ada' });

  assert.deepEqual(
    pending.map((p) => [p.id, p.label]),
    [
      [5, 'Ada'],
      [6, undefined],
    ],
  );
});

test('layout ready: applies the user-assigned label after adding the character', () => {
  const labels: Array<[number, string | undefined]> = [];
  const os = fakeOffice();
  os.setAgentLabel = (id, label) => {
    labels.push([id, label]);
  };
  const pending: PendingAgent[] = [];

  reconcileExistingAgents(os, [5], {}, {}, true, pending, {}, {}, { 5: 'Ada' });

  assert.deepEqual(labels, [[5, 'Ada']]);
});

test('layout ready: restores the host-reported terminal capability', () => {
  const os = fakeOffice();
  const pending: PendingAgent[] = [];

  reconcileExistingAgents(os, [5], {}, {}, true, pending, {}, {}, {}, { 5: true });

  assert.deepEqual(os.terminalAvailability, [5]);
});

test('layout not ready: terminal capability rides along on buffered agents', () => {
  const os = fakeOffice();
  const pending: PendingAgent[] = [];

  reconcileExistingAgents(os, [5], {}, {}, false, pending, {}, {}, {}, { 5: true });

  assert.deepEqual(
    pending.map((p) => [p.id, p.terminalAvailable]),
    [[5, true]],
  );
});

// ── missing metadata is tolerated (undefined seat fields) ───────

test('layout ready: agent with no metadata is still added with undefined fields', () => {
  const os = fakeOffice();
  const pending: PendingAgent[] = [];

  const addedDirectly = reconcileExistingAgents(os, [7], {}, {}, true, pending);

  assert.equal(addedDirectly, true);
  assert.deepEqual(os.calls, [
    {
      id: 7,
      palette: undefined,
      hueShift: undefined,
      seatId: undefined,
      skipSpawnEffect: true,
      folderName: undefined,
      providerId: undefined,
    },
  ]);
});
