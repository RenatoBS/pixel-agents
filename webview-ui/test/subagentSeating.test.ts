import assert from 'node:assert/strict';

import { test } from 'vitest';

import { OfficeState } from '../src/office/engine/officeState.js';
import { Direction } from '../src/office/types.js';

test('a sub-agent can occupy a seat without adding a persisted assignment', () => {
  const office = new OfficeState();
  office.seats.set('parent-seat', {
    uid: 'parent-seat',
    seatCol: 2,
    seatRow: 2,
    facingDir: Direction.DOWN,
    assigned: false,
  });
  office.addAgent(1);
  office.seats.set('subagent-seat', {
    uid: 'subagent-seat',
    seatCol: 4,
    seatRow: 2,
    facingDir: Direction.DOWN,
    assigned: false,
  });

  const subagentId = office.addSubagent(1, 'task-1');
  office.reassignSeat(subagentId, 'subagent-seat');

  assert.equal(office.characters.get(subagentId)?.seatId, 'subagent-seat');
  assert.equal(office.seats.get('subagent-seat')?.assigned, true);
  assert.equal(Object.hasOwn(office.getAgentSeatsPayload(), String(subagentId)), false);
});
