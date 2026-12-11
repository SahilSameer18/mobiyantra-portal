import assert from 'node:assert/strict';
import test from 'node:test';
import { Leave } from '../src/modules/leave/leave.model.js';

function createLeave(overrides = {}) {
  return new Leave({
    employeeId: '100000000000000000000001',
    type: 'paid',
    startDate: '2026-12-03',
    endDate: '2026-12-04',
    days: 2,
    reason: '  Personal commitment  ',
    ...overrides,
  });
}

test('leave starts pending with no Admin decision', async () => {
  const leave = createLeave();
  await leave.validate();
  assert.equal(leave.status, 'pending');
  assert.equal(leave.reason, 'Personal commitment');
  assert.equal(leave.decidedBy, null);
  assert.equal(leave.decidedAt, null);
  assert.equal(leave.remark, null);
  assert.equal(Leave.schema.path('employeeId').options.ref, 'Employee');
});

test('both paid and permission leave accept whole-day requests', async () => {
  await createLeave({ type: 'paid' }).validate();
  await createLeave({ type: 'permission' }).validate();
});

test('leave rejects invalid types, counts, references, and missing required fields', async () => {
  for (const [field, value] of [
    ['employeeId', 'invalid-id'],
    ['employeeId', null],
    ['type', 'wfh'],
    ['type', null],
    ['startDate', null],
    ['startDate', '2026-02-30'],
    ['startDate', '2026-12-03T00:00:00.000Z'],
    ['endDate', null],
    ['endDate', 'invalid'],
    ['endDate', '2026-02-29'],
    ['days', 0],
    ['days', -1],
    ['days', 0.5],
    ['days', null],
    ['reason', '   '],
    ['status', 'completed'],
    ['status', null],
  ]) {
    await assert.rejects(createLeave({ [field]: value }).validate(),
      (error) => Boolean(error.errors[field]), `${field} should be rejected`);
  }
});

test('Leave declares the employee/history and Admin queue indexes', () => {
  const keys = Leave.schema.indexes().map(([fields]) => fields);
  assert.deepEqual(keys, [
    { employeeId: 1, status: 1, startDate: 1, endDate: 1 },
    { employeeId: 1, createdAt: -1 },
    { status: 1, createdAt: -1 },
    { 'decisionEmail.status': 1, 'decisionEmail.nextAttemptAt': 1 },
  ]);
});
