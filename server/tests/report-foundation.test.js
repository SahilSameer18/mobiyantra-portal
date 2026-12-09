import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { Employee } from '../src/modules/employees/employee.model.js';
import { Leave } from '../src/modules/leave/leave.model.js';
import { createCalendarSnapshot } from '../src/modules/leave/leave.calculations.js';
import { getLeaveReportSource } from '../src/modules/leave/leave.service.js';
import { LEAVE_REPORT_MAX_ROWS } from '../src/modules/leave/leave.validation.js';
import { parseReportQuery } from '../src/modules/reports/report.validation.js';
import { calculateReportStatistics } from '../src/modules/reports/report.calculations.js';
import { buildLeaveReport } from '../src/modules/reports/report.service.js';

const ownerId = '100000000000000000000001';
const adminId = '100000000000000000000002';
const otherId = '100000000000000000000003';
const departmentId = '300000000000000000000001';
const now = new Date('2028-02-20T06:00:00.000Z');
const range = { from: '2028-02-01', to: '2028-02-29' };
const args = { actorId: ownerId, employeeId: ownerId, query: range };

function request(overrides = {}, closures = []) {
  const row = { _id: new mongoose.Types.ObjectId(), employeeId: ownerId, type: 'paid', status: 'approved',
    startDate: '2028-02-01', endDate: '2028-02-01', days: 1, createdAt: new Date('2028-01-15T10:00:00.000Z'),
    reason: 'PRIVATE REASON', remark: 'PRIVATE REMARK', attachment: { storageKey: 'PRIVATE KEY' },
    decisionEmail: { to: 'PRIVATE ADDRESS' }, __v: 9, ...overrides };
  row.calendarSnapshot = createCalendarSnapshot({ departmentId, workingDays: [1, 2, 3, 4, 5],
    officeClosedDates: closures, startDate: row.startDate, endDate: row.endDate });
  return row;
}

function setup(t, { requests = [], accounts = {}, usage, failSource = false, failBalance = false } = {}) {
  const session = {};
  const people = {
    [ownerId]: { role: 'employee', status: 'active', fullName: 'Fictional Alpha', joinDate: '2020-01-01' },
    [adminId]: { role: 'admin', status: 'active', fullName: 'Fictional Admin' },
    [otherId]: { role: 'employee', status: 'disabled', fullName: 'Fictional Former', joinDate: '2020-01-01' },
    ...accounts,
  };
  const state = { transactions: 0, sourceReads: 0, balanceReads: 0 };
  const query = read => {
    let attached = false, cap = Infinity;
    const result = {
      select: () => result,
      session: value => { assert.equal(value, session); attached = true; return result; },
      sort: order => { assert.deepEqual(order, { createdAt: -1, _id: -1 }); return result; },
      limit: value => { assert.equal(value, LEAVE_REPORT_MAX_ROWS + 1); cap = value; return result; },
      lean: () => result,
      then: (resolve, reject) => Promise.resolve().then(() => {
        assert.ok(attached, 'Every source read must share the snapshot session');
        const value = read(); return Array.isArray(value) ? value.slice(0, cap) : value;
      }).then(resolve, reject),
    };
    return result;
  };
  t.mock.method(mongoose.connection, 'transaction', async (callback, options) => {
    assert.deepEqual(options, { readConcern: { level: 'snapshot' }, readPreference: 'primary' });
    state.transactions++; return callback(session);
  });
  t.mock.method(Employee, 'findById', id => query(() => people[String(id)] ?? null));
  t.mock.method(Employee, 'findOneAndUpdate', () => assert.fail('Reporting must never write employee guards'));
  t.mock.method(Leave, 'find', filter => {
    if (!filter.startDate) {
      state.balanceReads++;
      assert.deepEqual(filter, { employeeId: args.employeeId, type: 'paid', status: 'approved' });
      return query(() => {
        if (failBalance) throw new Error('Balance database unavailable');
        return usage ?? requests.filter(row => String(row.employeeId) === ownerId && row.status === 'approved' && row.type === 'paid');
      });
    }
    state.sourceReads++;
    assert.equal(String(filter.employeeId), args.employeeId);
    return query(() => {
      if (failSource) throw new Error('Report database unavailable');
      return requests.filter(row => String(row.employeeId) === ownerId
        && row.startDate <= filter.startDate.$lte && row.endDate >= filter.endDate.$gte
        && (!filter.type || row.type === filter.type) && (!filter.status || row.status === filter.status))
        .sort((a, b) => b.createdAt - a.createdAt || String(b._id).localeCompare(String(a._id)));
    });
  });
  return state;
}

test('report defaults use the IST year, including midnight and leap-year boundaries', () => {
  assert.deepEqual(parseReportQuery({}, { now: new Date('2027-12-31T18:30:00.000Z') }), {
    from: '2028-01-01', to: '2028-12-31', page: 1, limit: 20,
  });
  assert.equal(parseReportQuery({}, { now: new Date('2027-12-31T18:29:59.000Z') }).to, '2027-12-31');
  assert.deepEqual(parseReportQuery({ ...range, type: 'permission', status: 'cancelled', page: '2', limit: '100' }), {
    ...range, type: 'permission', status: 'cancelled', page: 2, limit: 100,
  });
});

test('strict report filters reject malformed, repeated, numeric and injected inputs', () => {
  for (const input of [null, [], { from: range.from }, { to: range.to }, { from: '2028-02-30', to: range.to },
    { from: range.to, to: range.from }, { from: '2028-01-01', to: '2029-01-01' },
    { employeeId: otherId }, { type: { $ne: 'paid' } }, { status: ['approved'] },
    { status: 'all' }, { type: 'wfh' }, { page: 1 }, { page: '0' }, { page: '-1' }, { page: '1e2' },
    { limit: '101' }, { page: '9007199254740991', limit: '100' }]) {
    assert.throws(() => parseReportQuery(input), error => error.statusCode === 400);
  }
  assert.throws(() => parseReportQuery({ from: '2028-01-01', to: '2029-01-01' }), /Report range cannot exceed 366 days/);
});

test('foundation returns safe data, matching status counts and 50/50 Approved day usage', async t => {
  const records = [request(), request({ type: 'permission', startDate: '2028-02-02', endDate: '2028-02-02' }),
    ...['pending', 'rejected', 'cancelled'].map(status => request({ status }))];
  const state = setup(t, { requests: records });
  const report = await buildLeaveReport(args, { now });
  assert.deepEqual(report.employee, { _id: ownerId, fullName: 'Fictional Alpha' });
  assert.deepEqual(report.summary, { totalRequests: 5, pending: 1, approved: 2, rejected: 1, cancelled: 1,
    paidApprovedDays: 1, permissionApprovedDays: 1 });
  assert.deepEqual(report.charts.leaveTypeUsage, { unit: 'working_days', totalDays: 2, items: [
    { type: 'paid', days: 1, percentage: 50 }, { type: 'permission', days: 1, percentage: 50 },
  ] });
  assert.equal(report.charts.monthlyRequests[0].totalRequests, 5);
  assert.deepEqual(report.charts.monthlyStatuses[0], { month: '2028-02', pending: 1, approved: 2, rejected: 1, cancelled: 1 });
  assert.equal(report.currentBalance.data.paidUsedDays, 1);
  assert.equal(state.transactions, 1);
  assert.ok(!JSON.stringify(report).includes('PRIVATE'));
  for (const row of report.rows) assert.deepEqual(Object.keys(row).sort(), [
    '_id', 'type', 'status', 'startDate', 'endDate', 'requestWorkingDays', 'approvedWorkingDaysInPeriod', 'appliedAt',
  ].sort());
});

test('month buckets count cross-month requests once and retain zero months', async t => {
  setup(t, { requests: [request({ startDate: '2028-01-31', endDate: '2028-02-02', days: 3 })] });
  const annual = await buildLeaveReport({ ...args, query: {} }, { now });
  assert.equal(annual.charts.monthlyRequests.length, 12);
  assert.equal(annual.charts.monthlyRequests[0].totalRequests, 1);
  assert.equal(annual.charts.monthlyRequests[1].totalRequests, 0);
  assert.equal(annual.charts.monthlyRequests.reduce((sum, item) => sum + item.totalRequests, 0), annual.summary.totalRequests);
  const february = await buildLeaveReport(args, { now });
  assert.equal(february.charts.monthlyRequests[0].totalRequests, 1);
  assert.equal(february.rows[0].requestWorkingDays, 3);
  assert.equal(february.rows[0].approvedWorkingDaysInPeriod, 2);
});

test('saved closures, leap days and year limits keep correct day/month units', async t => {
  setup(t, { requests: [request({ startDate: '2028-02-28', endDate: '2028-03-01', days: 2 }, ['2028-02-29'])] });
  const report = await buildLeaveReport(args, { now });
  assert.equal(report.summary.paidApprovedDays, 1);
  assert.equal(report.currentBalance.data.paidUsedDays, 2);
  assert.equal(calculateReportStatistics({ rows: [], from: '9999-01-01', to: '9999-12-31' }).charts.monthlyRequests.length, 12);
  const crossing = calculateReportStatistics({ rows: [], from: '2027-12-31', to: '2028-01-01' });
  assert.deepEqual(crossing.charts.monthlyRequests.map(item => item.month), ['2027-12', '2028-01']);
});

test('type/status filters apply throughout the report while current Paid balance stays unfiltered', async t => {
  const outside = request({ startDate: '2027-01-04', endDate: '2027-01-04', days: 1 });
  setup(t, { requests: [request(), outside, request({ type: 'permission', status: 'pending' })] });
  const report = await buildLeaveReport({ ...args, query: { ...range, type: 'permission', status: 'pending' } }, { now });
  assert.equal(report.rows.length, 1);
  assert.equal(report.summary.pending, 1);
  assert.equal(report.summary.approved, 0);
  assert.equal(report.charts.leaveTypeUsage.totalDays, 0);
  assert.equal(report.currentBalance.data.paidUsedDays, 2);
  assert.equal(report.availability.canExport, true);
});

test('empty reports return null percentages and an explicit no-matching-data state', async t => {
  setup(t);
  const report = await buildLeaveReport(args, { now });
  assert.equal(report.availability.isEmpty, true);
  assert.equal(report.availability.canExport, false);
  assert.equal(report.currentBalance.status, 'available');
  assert.equal(report.charts.leaveTypeUsage.items[0].percentage, null);
  assert.equal(report.charts.leaveTypeUsage.items[1].percentage, null);
});

test('pagination metadata does not truncate internal rows or change chart totals', async t => {
  const firstId = new mongoose.Types.ObjectId('500000000000000000000001');
  const secondId = new mongoose.Types.ObjectId('500000000000000000000002');
  setup(t, { requests: [request({ _id: firstId }), request({ _id: secondId })] });
  const report = await buildLeaveReport({ ...args, query: { ...range, page: '5', limit: '1' } }, { now });
  assert.equal(report.rows.length, 2, 'Phase 2 will slice only the public detail page');
  assert.equal(report.rows[0]._id, String(secondId));
  assert.equal(report.summary.totalRequests, 2);
  assert.deepEqual(report.pagination, { page: 5, limit: 1, total: 2, totalPages: 2 });
  assert.equal(report.availability.canExport, true);
});

test('source denies invalid/foreign identities before querying Leave', async t => {
  const state = setup(t);
  for (const [actorId, employeeId, code] of [['bad', ownerId, 400], [ownerId, 'bad', 400],
    [ownerId, otherId, 403], [otherId, otherId, 403], ['900000000000000000000000', ownerId, 404],
    [adminId, '900000000000000000000000', 404], [adminId, adminId, 404]]) {
    await assert.rejects(buildLeaveReport({ actorId, employeeId, query: range }, { now }), error => error.statusCode === code);
  }
  assert.equal(state.sourceReads, 0);
});

test('active Admin reads an active employee report through the same source', async t => {
  setup(t, { requests: [request()] });
  assert.equal((await buildLeaveReport({ ...args, actorId: adminId }, { now })).summary.approved, 1);
});

test('disabled targets retain Admin history with explicit unavailable balance', async t => {
  const state = setup(t, { requests: [request()], accounts: {
    [ownerId]: { role: 'employee', status: 'disabled', fullName: 'Fictional Former', joinDate: '2020-01-01' },
  } });
  const report = await buildLeaveReport({ ...args, actorId: adminId }, { now });
  assert.equal(report.summary.approved, 1);
  assert.equal(report.currentBalance.status, 'unavailable');
  assert.equal(report.currentBalance.reason, 'employee_disabled');
  assert.equal(report.currentBalance.data, null);
  assert.equal(state.balanceReads, 0);
});

test('missing verified joining date yields an explicit balance prerequisite', async t => {
  setup(t, { accounts: { [ownerId]: { role: 'employee', status: 'active', fullName: 'Fictional', joinDate: null } } });
  const report = await buildLeaveReport(args, { now });
  assert.equal(report.currentBalance.reason, 'joining_date_missing');
  assert.equal(report.currentBalance.data, null);
});

test('inactive Admin actors and Pending employee actors cannot read reports', async t => {
  setup(t, { accounts: {
    [ownerId]: { role: 'employee', status: 'pending', fullName: 'Fictional Pending' },
    [adminId]: { role: 'admin', status: 'disabled' },
  } });
  await assert.rejects(buildLeaveReport({ ...args, actorId: adminId }, { now }), error => error.statusCode === 403);
  await assert.rejects(buildLeaveReport(args, { now }), error => error.statusCode === 403);
});

test('legacy full totals stay usable but partial legacy Approved allocation requires reconciliation', async t => {
  const record = { ...request({ startDate: '2028-01-31', endDate: '2028-02-02', days: 3 }), calendarSnapshot: null };
  setup(t, { requests: [record] });
  assert.equal((await buildLeaveReport({ ...args, query: {} }, { now })).summary.paidApprovedDays, 3);
  await assert.rejects(buildLeaveReport(args, { now }), error => error.statusCode === 409 && /Historical/.test(error.message));
});

test('corrupt stored counts and calendar evidence never become plausible report figures', async t => {
  setup(t, { requests: [{ ...request(), days: 8 }] });
  await assert.rejects(buildLeaveReport(args, { now }), error => error.statusCode === 409);
});

test('report dependency failures propagate rather than becoming empty-success results', async t => {
  setup(t, { failSource: true });
  await assert.rejects(buildLeaveReport(args, { now }), /Report database unavailable/);
});

test('unfiltered balance failure propagates even if the selected request list is empty', async t => {
  setup(t, { failBalance: true });
  await assert.rejects(buildLeaveReport(args, { now }), /Balance database unavailable/);
});

test('report overflow fails before allocation/balance, never silently truncates', async t => {
  const state = setup(t, { requests: Array(LEAVE_REPORT_MAX_ROWS + 1).fill(request()) });
  await assert.rejects(buildLeaveReport(args, { now }), error => error.statusCode === 413);
  assert.equal(state.balanceReads, 0);
});

test('internal Leave source validates filters even if the HTTP parser is bypassed', async () => {
  for (const filters of [{ ...range, type: { $ne: 'paid' } }, { ...range, status: 'all' }, { ...range, page: 1 }]) {
    await assert.rejects(getLeaveReportSource({ actorId: ownerId, employeeId: ownerId, filters }), error => error.statusCode === 400);
  }
});

test('rounded shares sum to exactly 100 and unsupported source categories fail', () => {
  const row = { startDate: range.from, status: 'approved', type: 'paid', approvedWorkingDaysInPeriod: 1 };
  const stats = calculateReportStatistics({ rows: [row, { ...row, type: 'permission', approvedWorkingDaysInPeriod: 2 }], ...range });
  assert.deepEqual(stats.charts.leaveTypeUsage.items.map(item => item.percentage), [33.33, 66.67]);
  assert.throws(() => calculateReportStatistics({ rows: [{ ...row, type: 'wfh' }], ...range }), error => error.statusCode === 409);
});

test('a weekend-only intersection counts an Approved request but no Approved days', async t => {
  setup(t, { requests: [request({ startDate: '2028-02-04', endDate: '2028-02-07', days: 2 })] });
  const report = await buildLeaveReport({ ...args, query: { from: '2028-02-05', to: '2028-02-06' } }, { now });
  assert.equal(report.summary.approved, 1);
  assert.equal(report.summary.paidApprovedDays, 0);
  assert.equal(report.availability.isEmpty, false);
  assert.equal(report.availability.hasApprovedDays, false);
  assert.equal(report.availability.canExport, true);
  assert.equal(report.charts.leaveTypeUsage.items[0].percentage, null);
});

test('malformed stored identity and joining dates fail rather than returning invented metadata', async t => {
  setup(t, { accounts: { [ownerId]: { role: 'employee', status: 'active', fullName: ' ', joinDate: '2020-01-01' } } });
  await assert.rejects(buildLeaveReport(args, { now }), error => error.statusCode === 409);
  t.mock.method(Employee, 'findById', () => {
    const result = Promise.resolve({ role: 'employee', status: 'active', fullName: 'Fictional', joinDate: 'bad' });
    result.select = () => result; result.session = () => result; return result;
  });
  await assert.rejects(buildLeaveReport(args, { now }), error => error.statusCode === 409);
});

test('Admin cannot inspect a Pending target as an eligible report employee', async t => {
  setup(t, { accounts: { [ownerId]: { role: 'employee', status: 'pending', fullName: 'Fictional Pending' } } });
  await assert.rejects(buildLeaveReport({ ...args, actorId: adminId }, { now }), error => error.statusCode === 403);
});

test('malformed application timestamps need reconciliation instead of a fabricated application date', async t => {
  setup(t, { requests: [{ ...request(), createdAt: new Date('bad') }] });
  await assert.rejects(buildLeaveReport(args, { now }), error => error.statusCode === 409);
});

test('corrupt all-time paid usage fails even when the filtered report has no Paid records', async t => {
  setup(t, { usage: [{ days: 0 }] });
  await assert.rejects(buildLeaveReport({ ...args, query: { ...range, type: 'permission' } }, { now }), error => error.statusCode === 409);
});
