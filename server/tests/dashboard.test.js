import assert from 'node:assert/strict';
import { once } from 'node:events';
import { before, after, test } from 'node:test';
import mongoose from 'mongoose';
import app from '../src/app.js';
import { Employee } from '../src/modules/employees/employee.model.js';
import { Department } from '../src/modules/organizations/organizations.model.js';
import { Attendance } from '../src/modules/attendance/attendance.model.js';
import { Leave } from '../src/modules/leave/leave.model.js';
import { Holiday } from '../src/modules/holidays/holiday.model.js';
import { AuthSession } from '../src/modules/auth/auth.model.js';
import { issueSessionTokens } from '../src/modules/auth/auth.session.js';
import { getDashboard } from '../src/modules/dashboard/dashboard.service.js';
import { addDashboardDays, parseDashboardQuery } from '../src/modules/dashboard/dashboard.validation.js';
import { getLeaveDashboardSource } from '../src/modules/leave/leave.service.js';
import { createCalendarSnapshot } from '../src/modules/leave/leave.calculations.js';
import { getTodayIST } from '../src/utils/dates.js';

const owner = '100000000000000000000001', other = '100000000000000000000002';
const departmentId = '200000000000000000000001';
const fixedNow = new Date('2028-02-15T06:00:00Z');
let server, base;
before(async () => { server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); base = `http://127.0.0.1:${server.address().port}/api/dashboard`; });
after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));

function row(index, startDate, endDate = startDate, extra = {}) {
  return { _id: String(index).padStart(24, '0'), employeeId: owner, type: 'paid', status: 'approved',
    startDate, endDate, days: (Date.parse(endDate) - Date.parse(startDate)) / 86400000 + 1,
    calendarSnapshot: createCalendarSnapshot({ departmentId, workingDays: [1, 2, 3, 4, 5, 6, 7],
      officeClosedDates: [], startDate, endDate }), createdAt: new Date(Date.UTC(2028, 0, index)),
    reason: 'PRIVATE REASON', remark: 'PRIVATE REMARK', attachment: { storageKey: 'PRIVATE KEY' }, __v: 10, ...extra };
}

function setup(t) {
  const state = { employee: { _id: owner, fullName: 'Dashboard Employee', role: 'employee', status: 'active',
    joinDate: '2020-01-01', department: departmentId, passwordVersion: 0, email: 'PRIVATE EMAIL' },
  rows: [], holidays: [], workingDays: [1, 2, 3, 4, 5], attendance: null, revoked: false, fail: false, missingDepartment: false };
  const session = {}, authSession = { _id: '700000000000000000000001', employeeId: owner, passwordVersion: 0,
    refreshGeneration: 0, expiresAt: new Date(Date.now() + 60000) };
  let inTransaction = false;
  const q = read => {
    let attached = false, cap = Infinity, sorting;
    const result = { select: () => result, lean: () => result,
      session: supplied => { assert.equal(supplied, session); attached = true; return result; },
      limit: limit => { cap = limit; return result; }, sort: sort => { sorting = sort; return result; },
      then: (resolve, reject) => Promise.resolve().then(() => {
        if (inTransaction) assert.ok(attached, 'Snapshot reads must use the same session');
        if (state.fail && inTransaction) throw new Error('PRIVATE DATABASE ERROR');
        const value = read();
        if (!Array.isArray(value)) return value;
        const rows = [...value];
        if (sorting) rows.sort((a, b) => {
          for (const [key, direction] of Object.entries(sorting)) {
            if (a[key] > b[key]) return direction;
            if (a[key] < b[key]) return -direction;
          }
          return 0;
        });
        return rows.slice(0, cap);
      }).then(resolve, reject) };
    return result;
  };
  const matches = (record, filter) => Object.entries(filter).every(([key, expected]) => {
    if (expected && typeof expected === 'object' && !(expected instanceof mongoose.Types.ObjectId)) {
      return Object.entries(expected).every(([operator, value]) => operator === '$lte' ? record[key] <= value : record[key] >= value);
    }
    return String(record[key]) === String(expected);
  });
  t.mock.method(mongoose.connection, 'transaction', async (callback, options) => {
    assert.deepEqual(options, { readConcern: { level: 'snapshot' }, readPreference: 'primary' });
    inTransaction = true; try { return await callback(session); } finally { inTransaction = false; }
  });
  t.mock.method(Employee, 'findById', id => q(() => String(id) === owner ? { ...state.employee } : null));
  t.mock.method(Employee, 'exists', () => q(() => state.employee));
  t.mock.method(Department, 'findById', () => q(() => state.missingDepartment ? null : { workingDays: state.workingDays }));
  t.mock.method(Leave, 'find', filter => q(() => state.rows.filter(record => matches(record, filter))));
  t.mock.method(Leave, 'countDocuments', filter => q(() => state.rows.filter(record => matches(record, filter)).length));
  t.mock.method(Holiday, 'find', filter => q(() => state.holidays.filter(record => matches(record, filter))));
  t.mock.method(Attendance, 'findOne', () => q(() => state.attendance));
  t.mock.method(AuthSession, 'findOne', () => q(() => state.revoked ? null : authSession));
  state.session = session;
  state.cookie = () => `hrms_session=${issueSessionTokens(authSession, 0).accessToken}`;
  return state;
}

const overview = () => getDashboard({ employeeId: owner });
const week = date => getDashboard({ employeeId: owner, query: date ? { date } : {} }, { now: fixedNow, weekOnly: true });
async function http(path, cookie, expected) {
  const response = await fetch(base + path, { headers: cookie ? { Cookie: cookie } : {} });
  const json = await response.json();
  assert.equal(response.status, expected, json.message);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return json;
}

test('week validation uses IST dates, Monday-Sunday, leap dates and year boundaries', () => {
  assert.deepEqual(parseDashboardQuery({}, { week: true, now: new Date('2028-02-28T18:30:00Z') }),
    { selectedDate: '2028-02-29', from: '2028-02-28', to: '2028-03-05' });
  assert.deepEqual(parseDashboardQuery({ date: '2027-01-01' }, { week: true }),
    { selectedDate: '2027-01-01', from: '2026-12-28', to: '2027-01-03' });
  for (const query of [{ date: '2027-02-29' }, { date: ['2028-02-01'] }, { date: '' }, { employeeId: other }, { date: '9999-12-31' }]) {
    assert.throws(() => parseDashboardQuery(query, { week: true }), { statusCode: 400 });
  }
  assert.throws(() => parseDashboardQuery({ date: '2028-02-01' }), { statusCode: 400 });
});

test('empty personal overview returns real zeroes, current balance and explicit missing internship', async t => {
  setup(t);
  const result = await overview();
  assert.equal(result.leave.month.approvedRequests, 0);
  assert.equal(result.leave.month.paidApprovedDays, 0);
  assert.equal(result.leave.pendingRequests, 0);
  assert.deepEqual(result.leave.recentRequests, []);
  assert.equal(result.leave.balance.status, 'available');
  assert.equal(result.leave.balance.data.permissionUnlimited, true);
  assert.equal(result.attendance.status, 'not_punched_in');
  assert.deepEqual(result.internship, { status: 'unavailable', reason: 'internship_not_verified', data: null });
  assert.equal(result.week.data.days.length, 7);
  assert.deepEqual(result.employee, { _id: owner, fullName: 'Dashboard Employee' });
});

test('monthly overlap, all-time Pending, latest five and future Paid reservations use separate scopes', async t => {
  const state = setup(t);
  state.rows = [row(1, '2028-01-31', '2028-02-02'), row(2, '2028-02-15', undefined, { type: 'permission' }),
    row(3, '2028-03-01'), row(4, '2020-01-01', undefined, { status: 'pending' }),
    row(5, '2030-01-01', undefined, { status: 'pending', type: 'permission' }),
    row(6, '2028-02-20', undefined, { status: 'rejected' }), row(7, '2028-02-21', undefined, { status: 'cancelled' }),
    row(8, '2028-02-15', undefined, { employeeId: other })];
  const data = await getLeaveDashboardSource({ employeeId: owner }, { now: fixedNow, session: state.session });
  assert.deepEqual(data.month, { from: '2028-02-01', to: '2028-02-29', approvedRequests: 2, paidApprovedDays: 2 });
  assert.equal(data.pendingRequests, 2);
  assert.equal(data.balance.data.paidUsedDays, 4);
  assert.deepEqual(data.recentRequests.map(entry => entry._id), [7, 6, 5, 4, 3].map(id => String(id).padStart(24, '0')));
  assert.ok(!JSON.stringify(data).includes('PRIVATE'));
});

test('week preserves own frozen Leave beside later closures, observances and weekly offs', async t => {
  const state = setup(t);
  state.rows = [row(1, '2028-02-15'), row(2, '2028-02-16', undefined, { status: 'pending' }),
    row(3, '2028-02-17', undefined, { employeeId: other })];
  state.holidays = [{ _id: 'a', date: '2028-02-15', name: 'Closure', officeClosed: true },
    { _id: 'b', date: '2028-02-15', name: 'Second listing', officeClosed: true },
    { _id: 'c', date: '2028-02-16', name: 'Observance', officeClosed: false }];
  const result = await week('2028-02-15');
  const days = result.week.data.days;
  assert.equal(days[1].plannedStatus, 'office_closed');
  assert.equal(days[1].leave.requestId, String(1).padStart(24, '0'));
  assert.equal(days[1].holidays.length, 2);
  assert.equal(days[2].plannedStatus, 'office');
  assert.equal(days[2].leave, null);
  assert.equal(days[3].leave, null);
  assert.equal(days[5].plannedStatus, 'week_off');
  assert.equal(result.leave, undefined);
  assert.equal(result.attendance, undefined);
});

test('known missing employment context is unavailable, not fabricated balance/schedule', async t => {
  const state = setup(t);
  state.employee.joinDate = null;
  let result = await overview();
  assert.equal(result.leave.balance.reason, 'joining_date_missing');
  assert.equal(result.week.reason, 'joining_date_missing');
  state.employee.joinDate = '2028-02-16';
  result = await week('2028-02-15');
  assert.equal(result.week.data.days[1].plannedStatus, 'before_joining');
  state.missingDepartment = true;
  assert.equal((await week()).week.reason, 'department_missing');
});

test('bad schedules, duplicate Leave and unverifiable calendars fail instead of showing a false plan', async t => {
  const state = setup(t);
  state.workingDays = [1, 1];
  await assert.rejects(week(), { statusCode: 409 });
  state.workingDays = [1, 2, 3, 4, 5];
  state.rows = [row(1, '2028-02-15'), row(2, '2028-02-15')];
  await assert.rejects(week(), { statusCode: 409 });
  state.rows = [row(1, '2028-02-15', '2028-02-16', { calendarSnapshot: null })];
  await assert.rejects(week(), { statusCode: 409 });
  state.rows = [row(1, '2028-02-15', undefined, { calendarSnapshot: null })];
  assert.equal((await week()).week.data.days[1].leave.type, 'paid');
});

test('stored invalid Attendance times fail, while automatic half-day semantics remain unchanged', async t => {
  const state = setup(t), today = getTodayIST();
  state.attendance = { punchInAt: new Date(`${today}T08:00:00+05:30`), punchOutAt: new Date(`${today}T23:59:00+05:30`), punchOutSource: 'automatic' };
  assert.equal((await overview()).attendance.dayType, 'half_day');
  assert.equal((await overview()).attendance.workedMinutes, null);
  state.attendance.punchInAt = new Date(`${today}T23:59:30+05:30`);
  await assert.rejects(overview(), { statusCode: 409 });
});

test('routes require real sessions, current employee role and strictly permitted query fields', async t => {
  const state = setup(t);
  await http('/me', null, 401);
  await http('/me', state.cookie(), 200);
  await http('/me/week?date=2028-02-15', state.cookie(), 200);
  for (const path of ['/me?employeeId=other', '/me/week?date=2028-02-15&date=2028-02-16', '/me/week?role=admin']) {
    await http(path, state.cookie(), 400);
  }
  state.employee.role = 'admin';
  await http('/me', state.cookie(), 403);
  state.employee.role = 'employee';
  state.employee.status = 'disabled';
  await http('/me', state.cookie(), 403);
  state.employee.status = 'active';
  state.revoked = true;
  await http('/me', state.cookie(), 401);
});

test('database errors remain safe errors, and source limits never silently truncate', async t => {
  const state = setup(t);
  state.fail = true;
  const json = await http('/me', state.cookie(), 500);
  assert.ok(!JSON.stringify(json).includes('PRIVATE'));
  state.fail = false;
  state.rows = Array.from({ length: 5001 }, () => row(1, '2028-02-15'));
  await assert.rejects(week(), { statusCode: 413 });
});

test('Paid balance may be genuinely zero and corrupt stored totals never become an invented balance', async t => {
  const state = setup(t);
  state.employee.joinDate = '2028-02-01';
  state.rows = [row(1, '2028-02-15')];
  const read = () => getLeaveDashboardSource({ employeeId: owner }, { now: fixedNow, session: state.session });
  assert.equal((await read()).balance.data.paidAvailableDays, 0);
  state.rows[0].days = 2;
  await assert.rejects(read(), { statusCode: 409 });
  state.rows = Array.from({ length: 5001 }, () => row(1, '2028-02-15'));
  await assert.rejects(read(), { statusCode: 413 });
});

test('week responses reject excessive holidays and validate stored account context', async t => {
  const state = setup(t);
  state.holidays = Array.from({ length: 1001 }, () => ({ _id: 'a', date: '2028-02-15', name: 'Event', officeClosed: false }));
  await assert.rejects(week(), { statusCode: 413 });
  state.holidays = [];
  state.employee.fullName = '';
  await assert.rejects(week(), { statusCode: 409 });
  state.employee.fullName = 'Dashboard Employee';
  state.employee.status = 'pending';
  await assert.rejects(week(), { statusCode: 403 });
});

test('Attendance date drift cannot mix another office day into the overview', async t => {
  setup(t);
  const yesterday = new Date(Date.now() - 86400000);
  await assert.rejects(getDashboard({ employeeId: owner }, { now: yesterday }), { statusCode: 409 });
});
