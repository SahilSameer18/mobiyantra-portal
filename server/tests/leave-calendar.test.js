import assert from 'node:assert/strict';
import test from 'node:test';
import { Employee } from '../src/modules/employees/employee.model.js';
import { Leave } from '../src/modules/leave/leave.model.js';
import { listCalendarEmployees } from '../src/modules/employees/employee.service.js';
import { listCalendarLeave, getLeaveSummary, listEmployeeLeaveRequests } from '../src/modules/leave/leave.service.js';
import { createCalendarSnapshot, getLeaveDatesInRange, countLeaveDaysInRange } from '../src/modules/leave/leave.calculations.js';
import { parseCalendarLeaveRange } from '../src/modules/leave/leave.validation.js';

const ownerId = '100000000000000000000001';
const otherId = '100000000000000000000002';
const disabledId = '100000000000000000000003';
const adminId = '100000000000000000000004';
const pendingId = '100000000000000000000005';
const rejectedId = '100000000000000000000006';
const departmentId = '300000000000000000000001';
const range = { from: '2028-02-28', to: '2028-03-01' };
const workingDays = [1, 2, 3, 4, 5];

function leave(overrides = {}, closures = []) {
  const row = { employeeId: ownerId, type: 'paid', status: 'approved',
    startDate: range.from, endDate: range.to, days: 3, ...overrides };
  row.calendarSnapshot = createCalendarSnapshot({ departmentId, workingDays,
    officeClosedDates: closures, startDate: row.startDate, endDate: row.endDate });
  return row;
}

const query = (value, inspectProjection = () => {}) => {
  const result = Promise.resolve(value);
  result.select = fields => { inspectProjection(fields); return result; };
  result.lean = () => result;
  return result;
};

function setup(t, { records = [], accounts = {}, noEmployees = false } = {}) {
  const people = {
    [ownerId]: { _id: ownerId, role: 'employee', status: 'active', fullName: 'Fictional Alpha', company: 'Company One' },
    [otherId]: { _id: otherId, role: 'employee', status: 'active', fullName: 'Fictional Beta', company: 'Company Two' },
    [disabledId]: { _id: disabledId, role: 'employee', status: 'disabled', fullName: 'Fictional Former' },
    [adminId]: { _id: adminId, role: 'admin', status: 'active', fullName: 'Fictional Admin' },
    [pendingId]: { _id: pendingId, role: 'employee', status: 'pending', fullName: 'Fictional Pending' },
    [rejectedId]: { _id: rejectedId, role: 'employee', status: 'rejected', fullName: 'Fictional Rejected' },
    ...accounts,
  };
  const state = { leaveReads: 0, employeeReads: 0 };
  t.mock.method(Employee, 'findById', id => query(people[id] ?? null));
  t.mock.method(Employee, 'find', filter => {
    state.employeeReads++;
    assert.equal(filter.role, 'employee');
    assert.equal(filter.company, undefined, 'Office-wide visibility must not filter by company');
    const statuses = typeof filter.status === 'string' ? [filter.status] : filter.status.$in;
    assert.ok(statuses.every(status => ['active', 'disabled'].includes(status)));
    return query(noEmployees ? [] : Object.values(people).filter(person => person && person.role === 'employee' && statuses.includes(person.status)),
      projection => assert.equal(projection, '_id fullName'));
  });
  t.mock.method(Leave, 'find', filter => {
    state.leaveReads++;
    const ids = filter.employeeId.$in;
    assert.equal(filter.status, 'approved');
    assert.deepEqual(filter.startDate, { $lte: range.to });
    assert.deepEqual(filter.endDate, { $gte: range.from });
    return query(records.filter(row => ids.includes(String(row.employeeId)) && row.status === 'approved'
      && row.startDate <= range.to && row.endDate >= range.from),
    projection => assert.equal(projection, 'employeeId type startDate endDate days +calendarSnapshot'));
  });
  return state;
}

test('Calendar validates inclusive 366-day bounds and rejects invalid or unbounded dates', () => {
  assert.deepEqual(parseCalendarLeaveRange({ from: '2028-01-01', to: '2028-12-31' }), { from: '2028-01-01', to: '2028-12-31' });
  for (const input of [{ from: '2028-01-01', to: '2029-01-01' }, { from: '2028-02-30', to: range.to },
    { from: range.to, to: range.from }, { from: range.from }, { ...range, employeeId: ownerId }, { from: [range.from], to: range.to }]) {
    assert.throws(() => parseCalendarLeaveRange(input), error => error.statusCode === 400);
  }
});

test('date expansion clips saved working dates, excludes duplicate closures and matches range totals', () => {
  const record = leave({ startDate: '2028-02-25', endDate: '2028-03-01', days: 3 }, ['2028-02-29', '2028-02-29']);
  const dates = getLeaveDatesInRange({ leave: record, ...range });
  assert.deepEqual(dates, ['2028-02-28', '2028-03-01']);
  assert.equal(dates.length, countLeaveDaysInRange({ leave: record, ...range }));
  assert.deepEqual(getLeaveDatesInRange({ leave: record, from: '2028-02-26', to: '2028-02-27' }), []);
});

test('date expansion crosses years and supports the last valid four-digit date', () => {
  const record = leave({ startDate: '2027-12-31', endDate: '2028-01-03', days: 2 });
  assert.deepEqual(getLeaveDatesInRange({ leave: record, from: '2027-12-31', to: '2028-01-03' }), ['2027-12-31', '2028-01-03']);
  const last = leave({ startDate: '9999-12-31', endDate: '9999-12-31', days: 1 });
  assert.deepEqual(getLeaveDatesInRange({ leave: last, from: last.startDate, to: last.endDate }), ['9999-12-31']);
});

test('Calendar never guesses multi-day legacy dates or accepts inconsistent saved counts', () => {
  for (const record of [{ ...leave(), calendarSnapshot: null }, { ...leave(), days: 7 },
    { ...leave(), calendarSnapshot: { ...leave().calendarSnapshot, capturedAt: 'bad' } }]) {
    assert.throws(() => getLeaveDatesInRange({ leave: record, ...range }), error => error.statusCode === 409);
  }
});

test('legacy one-day totals prove their date for null or absent snapshots without recalculation', () => {
  // A Sunday is intentional: today's working schedule is not historical evidence.
  const record = { startDate: '2028-02-27', endDate: '2028-02-27', days: 1 };
  for (const row of [record, { ...record, calendarSnapshot: null }]) {
    assert.deepEqual(getLeaveDatesInRange({ leave: row, from: row.startDate, to: row.endDate }), [row.startDate]);
    assert.deepEqual(getLeaveDatesInRange({ leave: row, from: '2028-02-01', to: '2028-03-01' }), [row.startDate]);
    assert.deepEqual(getLeaveDatesInRange({ leave: row, from: '2028-02-28', to: '2028-03-01' }), []);
    assert.deepEqual(getLeaveDatesInRange({ leave: row, from: '2028-02-01', to: '2028-02-26' }), []);
  }
});

test('one-day exception rejects malformed totals/dates and never hides a corrupt saved snapshot', () => {
  const record = { startDate: '2028-02-28', endDate: '2028-02-28', days: 1 };
  for (const days of [0, -1, 0.5, 2, '1', NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => getLeaveDatesInRange({ leave: { ...record, days }, ...range }), error => error.statusCode === 409);
  }
  for (const row of [{ ...record, startDate: '2028-02-30', endDate: '2028-02-30' },
    { ...record, calendarSnapshot: {} }, { ...record, calendarSnapshot: { version: 1, capturedAt: 'bad' } }]) {
    assert.throws(() => getLeaveDatesInRange({ leave: row, ...range }), error => error.statusCode === 409);
  }
});

test('legacy multi-day spans remain unprovable even when the stored total is only one', () => {
  assert.throws(() => getLeaveDatesInRange({ leave: {
    startDate: '2028-02-28', endDate: '2028-03-01', days: 1, calendarSnapshot: null,
  }, ...range }), error => error.statusCode === 409);
});

test('Employee source authenticates the viewer even when there are no candidate employees', async t => {
  const state = setup(t);
  for (const [viewerId, code] of [['bad', 400], ['900000000000000000000000', 404], [disabledId, 403], [pendingId, 403], [rejectedId, 403]]) {
    await assert.rejects(listCalendarEmployees({ viewerId }), error => error.statusCode === code);
    await assert.rejects(listCalendarLeave({ viewerId, ...range }), error => error.statusCode === code);
  }
  assert.equal(state.employeeReads, 0);
  assert.equal(state.leaveReads, 0);
});

test('Employee source returns only names and IDs across companies with role-specific visibility', async t => {
  setup(t);
  const employees = await listCalendarEmployees({ viewerId: ownerId });
  assert.deepEqual(employees, [{ _id: ownerId, fullName: 'Fictional Alpha' }, { _id: otherId, fullName: 'Fictional Beta' }]);
  assert.deepEqual((await listCalendarEmployees({ viewerId: adminId })).map(row => row._id), [ownerId, otherId, disabledId]);
});

test('Approved Calendar entries are sorted and minimal; all other request/account states stay hidden', async t => {
  setup(t, { records: [leave({ employeeId: otherId, type: 'permission' }), leave(),
    leave({ employeeId: disabledId }), leave({ employeeId: adminId }),
    leave({ employeeId: pendingId }), leave({ employeeId: rejectedId }),
    ...['pending', 'rejected', 'cancelled'].map(status => ({ ...leave(), status, calendarSnapshot: null })),
  ] });
  const result = await listCalendarLeave({ viewerId: ownerId, ...range });
  assert.equal(result.length, 6);
  assert.deepEqual(result[0], { date: range.from, employee: { _id: ownerId, fullName: 'Fictional Alpha' }, type: 'paid' });
  assert.deepEqual(result[1], { date: range.from, employee: { _id: otherId, fullName: 'Fictional Beta' }, type: 'permission' });
  assert.equal(result.at(-1).date, range.to);
  const admin = await listCalendarLeave({ viewerId: adminId, ...range });
  assert.equal(admin.length, 9);
  assert.ok(admin.some(entry => entry.employee._id === disabledId));
});

test('hidden disabled legacy data cannot block employee Calendar but Admin receives reconciliation', async t => {
  setup(t, { records: [{ ...leave({ employeeId: disabledId }), calendarSnapshot: null }] });
  assert.deepEqual(await listCalendarLeave({ viewerId: ownerId, ...range }), []);
  await assert.rejects(listCalendarLeave({ viewerId: adminId, ...range }), error => error.statusCode === 409);
});

test('empty identity scope and empty Leave return empty entries without fabricated counts', async t => {
  const state = setup(t, { noEmployees: true });
  assert.deepEqual(await listCalendarLeave({ viewerId: adminId, ...range }), []);
  assert.equal(state.leaveReads, 0);
});

test('duplicate employee/date approvals fail explicitly instead of double-counting', async t => {
  setup(t, { records: [leave(), leave({ type: 'permission' })] });
  await assert.rejects(listCalendarLeave({ viewerId: ownerId, ...range }), error => error.statusCode === 409 && /Overlapping/.test(error.message));
});

test('source failures, malformed names and unsupported Leave types do not become empty success', async t => {
  setup(t, { records: [leave({ type: 'wfh' })] });
  await assert.rejects(listCalendarLeave({ viewerId: ownerId, ...range }), error => error.statusCode === 409);
  t.mock.method(Employee, 'find', () => query([{ _id: ownerId, fullName: ' ' }]));
  await assert.rejects(listCalendarLeave({ viewerId: ownerId, ...range }), error => error.statusCode === 409);
  t.mock.method(Employee, 'find', () => { throw new Error('Identity source unavailable'); });
  await assert.rejects(listCalendarLeave({ viewerId: ownerId, ...range }), /Identity source unavailable/);
});

test('Calendar, summary and history agree on approved days without sharing private details', async t => {
  const record = { ...leave(), _id: '500000000000000000000001', reason: 'Private', __v: 3,
    attachment: { storageKey: 'private' }, remark: 'Private' };
  setup(t, { records: [record] });
  const calendar = await listCalendarLeave({ viewerId: ownerId, ...range });
  t.mock.method(Leave, 'find', () => query([record]));
  const summary = await getLeaveSummary({ actorId: ownerId, employeeId: ownerId, ...range });
  assert.equal(calendar.length, summary.paidApprovedDays);
  t.mock.method(Leave, 'aggregate', async () => [{ items: [record], statusCounts: [{ _id: 'approved', count: 1 }] }]);
  const history = await listEmployeeLeaveRequests({ actorId: ownerId, employeeId: ownerId, ...range });
  assert.equal(summary.totalRequests, history.counts.total);
  assert.equal(history.items[0].days, summary.paidApprovedDays);
  assert.ok(!JSON.stringify(calendar).includes('Private'));
  assert.ok(!JSON.stringify(history).includes('private'));
});
