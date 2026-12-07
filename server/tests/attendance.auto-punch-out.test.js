import assert from 'node:assert/strict';
import test from 'node:test';
import { closeMissedPunchOuts } from '../src/modules/attendance/attendance.auto-punch-out.js';
import { Attendance } from '../src/modules/attendance/attendance.model.js';

test('auto punch-out includes today only from 11:59 PM IST and catches earlier open records', async ({ mock }) => {
  const write = mock.method(Attendance, 'updateMany', async () => {});
  const before = new Date('2028-02-29T18:28:59.999Z');
  const cutoff = new Date('2028-02-29T18:29:00.000Z');
  const afterMidnight = new Date('2028-02-29T18:30:00.000Z');

  await closeMissedPunchOuts(before);
  await closeMissedPunchOuts(cutoff);
  await closeMissedPunchOuts(afterMidnight);

  const filters = write.mock.calls.map(({ arguments: [filter] }) => filter);
  assert.deepEqual(filters, [
    { date: { $lte: '2028-02-28' }, punchOutAt: null, punchInAt: { $lte: before } },
    { date: { $lte: '2028-02-29' }, punchOutAt: null, punchInAt: { $lte: cutoff } },
    { date: { $lte: '2028-02-29' }, punchOutAt: null, punchInAt: { $lte: afterMidnight } },
  ]);
});
