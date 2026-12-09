import assert from 'node:assert/strict';
import { once } from 'node:events';
import { before, after, test } from 'node:test';
import mongoose from 'mongoose';
import { Employee } from '../src/modules/employees/employee.model.js';
import { Leave } from '../src/modules/leave/leave.model.js';
import { Holiday } from '../src/modules/holidays/holiday.model.js';
import { createCalendarSnapshot } from '../src/modules/leave/leave.calculations.js';
import { getCalendar, getCalendarOverview } from '../src/modules/calendar/calendar.service.js';
import { parseCalendarQuery } from '../src/modules/calendar/calendar.validation.js';

Object.assign(process.env, { NODE_ENV: 'test', MONGODB_URI: 'mongodb://127.0.0.1:27017/hrms_test',
  CLIENT_ORIGIN: 'http://localhost:5173', JWT_SECRET: 'a'.repeat(64) });
const { default: app } = await import('../src/app.js');
const { AuthSession } = await import('../src/modules/auth/auth.model.js');
const { issueSessionTokens } = await import('../src/modules/auth/auth.session.js');
const owner = '100000000000000000000001', admin = '100000000000000000000002';
const disabled = '100000000000000000000003', pending = '100000000000000000000004';
const query = { from: '2028-02-01', to: '2028-02-29' };
const now = new Date('2028-02-01T00:00:00Z');
let server, base;
before(async () => { server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); base = `http://127.0.0.1:${server.address().port}/api/calendar`; });
after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));

function request(employeeId = owner, startDate = '2028-02-01', endDate = startDate, extra = {}) {
  const calendarSnapshot = createCalendarSnapshot({ departmentId: '300000000000000000000001',
    workingDays: [1, 2, 3, 4, 5, 6, 7], officeClosedDates: [], startDate, endDate });
  return { employeeId, startDate, endDate, calendarSnapshot, type: 'paid', status: 'approved',
    days: (Date.parse(endDate) - Date.parse(startDate)) / 86400000 + 1,
    reason: 'SECRET REASON', remark: 'SECRET REMARK', __v: 5, ...extra };
}

function setup(t) {
  const people = new Map([
    [owner, { _id: owner, fullName: 'Calendar Owner', role: 'employee', status: 'active', passwordVersion: 0 }],
    [admin, { _id: admin, fullName: 'Calendar Admin', role: 'admin', status: 'active', passwordVersion: 0 }],
    [disabled, { _id: disabled, fullName: 'Former Employee', role: 'employee', status: 'disabled' }],
    [pending, { _id: pending, fullName: 'Pending Employee', role: 'employee', status: 'pending' }],
  ]);
  const state = { people, rows: [request(), request(disabled), request(pending), request(admin)], holidays: [], revoked: false, fail: false };
  const session = {}, sessions = new Map([owner, admin, disabled, pending].map((id, index) => [id, {
    _id: '70000000000000000000000' + (index + 1), employeeId: id, passwordVersion: 0,
    refreshGeneration: 0, expiresAt: new Date(Date.now() + 60000),
  }]));
  let inTransaction = false;
  const q = read => {
    let attached = false, cap = Infinity;
    const result = { select: () => result, lean: () => result, sort: () => result,
      session: supplied => { assert.equal(supplied, session); attached = true; return result; },
      limit: limit => { cap = limit; return result; },
      then: (resolve, reject) => Promise.resolve().then(() => {
        if (inTransaction) assert.ok(attached, 'Every source query uses the same session');
        const value = read(); return Array.isArray(value) ? value.slice(0, cap) : value;
      }).then(resolve, reject) };
    return result;
  };
  t.mock.method(mongoose.connection, 'transaction', async (callback, options) => {
    assert.deepEqual(options, { readConcern: { level: 'snapshot' }, readPreference: 'primary' });
    inTransaction = true; try { return await callback(session); } finally { inTransaction = false; }
  });
  t.mock.method(Employee, 'findById', id => q(() => people.get(String(id)) ?? null));
  t.mock.method(Employee, 'find', filter => q(() => [...people.values()].filter(person => person.role === filter.role
    && (typeof filter.status === 'string' ? person.status === filter.status : filter.status.$in.includes(person.status)))
    .map(({ _id, fullName }) => ({ _id, fullName }))));
  t.mock.method(Leave, 'find', filter => q(() => {
    if (state.fail) throw new Error('SECRET DATABASE DETAILS');
    return state.rows.filter(row => filter.employeeId.$in.includes(row.employeeId) && row.status === filter.status
      && row.startDate <= filter.startDate.$lte && row.endDate >= filter.endDate.$gte);
  }));
  t.mock.method(Holiday, 'find', filter => q(() => state.holidays.filter(row => row.date >= filter.date.$gte && row.date <= filter.date.$lte)));
  t.mock.method(AuthSession, 'findOne', filter => q(() => state.revoked ? null : sessions.get(String(filter.employeeId))));
  state.cookie = id => `hrms_session=${issueSessionTokens(sessions.get(id), 0).accessToken}`;
  return state;
}

const month = (viewerId = owner, extra = {}) => getCalendar({ viewerId, query: { ...query, ...extra } }, { now });
async function http(path, cookie, expected = 200) {
  const response = await fetch(base + path, { headers: cookie ? { Cookie: cookie } : {} });
  const json = await response.json(); assert.equal(response.status, expected, json.message);
  assert.equal(response.headers.get('cache-control'), 'no-store'); return json.data;
}

test('current month follows IST midnight and leap-year February', () => {
  assert.deepEqual(parseCalendarQuery({}, { now: new Date('2028-01-31T18:30:00Z') }), query);
  assert.deepEqual(parseCalendarQuery({}, { now: new Date('2027-12-31T18:29:59Z') }), { from: '2027-12-01', to: '2027-12-31' });
});

test('invalid, unknown, repeated, impossible and excessive date filters fail before reads', async () => {
  for (const query of [{ from: '2028-02-01' }, { to: '2028-02-01' }, { from: '', to: '' },
    { from: ['2028-02-01'], to: '2028-02-02' }, { employeeId: owner }, { month: '2' },
    { from: '2027-02-29', to: '2027-03-01' }, { from: '2028-03-01', to: '2028-02-01' },
    { from: '2028-01-01', to: '2029-01-01' }]) {
    await assert.rejects(getCalendar({ viewerId: owner, query }), error => error.statusCode === 400);
  }
  assert.deepEqual(parseCalendarQuery({ from: '2028-01-01', to: '2028-12-31' }), { from: '2028-01-01', to: '2028-12-31' });
});

test('employee calendar contains safe active names, zero days and no private fields', async t => {
  setup(t); const result = await month();
  assert.equal(result.days.length, 29); assert.equal(result.period.timezone, 'Asia/Kolkata');
  assert.deepEqual(result.days[0].leave, [{ employee: { _id: owner, fullName: 'Calendar Owner' }, type: 'paid' }]);
  assert.equal(result.days[0].onLeaveCount, 1);
  assert.deepEqual(result.days[1], { date: '2028-02-02', onLeaveCount: 0, leave: [], holidays: [], officeClosed: false });
  assert.doesNotMatch(JSON.stringify(result), /SECRET|__v|calendarSnapshot|Availability|password/);
});

test('Admin sees disabled history but pending and Admin identities are excluded', async t => {
  setup(t); const result = await month(admin);
  assert.deepEqual(result.days[0].leave.map(row => row.employee._id), [owner, disabled]);
});

test('only approved Leave is included and saved dates survive later holiday changes', async t => {
  const state = setup(t); state.rows = ['pending', 'rejected', 'cancelled'].map(status => request(owner, '2028-02-02', undefined, { status }));
  state.rows.push(request());
  state.holidays = [{ _id: 'closure1', name: 'Closure', date: '2028-02-01', officeClosed: true }];
  const result = await month(); assert.equal(result.days[0].onLeaveCount, 1); assert.equal(result.days[1].onLeaveCount, 0);
  assert.equal(result.days[0].officeClosed, true);
});

test('holiday listings remain distinct while same-date closures yield one boolean', async t => {
  const state = setup(t); state.holidays = [false, true, true].map((officeClosed, i) => ({ _id: 'holiday' + i,
    name: 'Fictional Holiday ' + i, date: '2028-02-02', officeClosed, category: null, __v: 5 }));
  state.holidays.push({ _id: 'ordinary', name: 'Observance', date: '2028-02-03', officeClosed: false });
  const result = await month(); assert.equal(result.days[1].holidays.length, 3); assert.equal(result.days[1].officeClosed, true);
  assert.equal(result.days[2].officeClosed, false); assert.doesNotMatch(JSON.stringify(result), /__v/);
});

test('unverifiable multi-day history and conflicting approved dates are clear errors', async t => {
  const state = setup(t); state.rows = [request(owner, '2028-02-01', '2028-02-03', { calendarSnapshot: null })];
  await assert.rejects(month(), error => error.statusCode === 409);
  state.rows = [request(), request()]; await assert.rejects(month(), error => error.statusCode === 409);
});

test('legacy one-day dates work through HTTP with safe fields and duplicate protection', async t => {
  const state = setup(t);
  state.rows = [request(owner, '2028-02-01', undefined, { calendarSnapshot: null }),
    request(owner, '2028-02-02', undefined, { calendarSnapshot: null, type: 'permission' })];
  const path = '?from=2028-02-01&to=2028-02-29';
  const data = await http(path, state.cookie(owner));
  assert.equal(data.days[0].onLeaveCount, 1); assert.equal(data.days[1].leave[0].type, 'permission');
  assert.doesNotMatch(JSON.stringify(data), /SECRET|calendarSnapshot|__v/);
  state.rows.push({ ...state.rows[0] });
  await http(path, state.cookie(owner), 409);
});

test('one-day legacy overview keeps role visibility and distinct upcoming employee totals', async t => {
  const state = setup(t);
  state.rows = [request(owner, '2028-02-01', undefined, { calendarSnapshot: null }),
    request(owner, '2028-02-02', undefined, { calendarSnapshot: null }),
    request(owner, '2028-02-03', undefined, { calendarSnapshot: null }),
    request(disabled, '2028-02-02', undefined, { calendarSnapshot: null }),
    request(pending, '2028-02-02', undefined, { calendarSnapshot: null })];
  const own = await getCalendarOverview({ viewerId: owner }, { now });
  assert.equal(own.today.onLeaveCount, 1); assert.equal(own.upcoming.employeeCount, 1);
  assert.equal(own.upcoming.days.length, 2);
  const managed = await getCalendarOverview({ viewerId: admin }, { now });
  assert.equal(managed.upcoming.employeeCount, 2);
  assert.ok(managed.upcoming.days.every(day => day.leave.every(row => row.employee._id !== pending)));
});

test('today/upcoming separates today and counts a repeated employee once across dates', async t => {
  const state = setup(t); state.rows = [request(owner, '2028-02-01', '2028-02-03'), request(owner, '2028-03-03')];
  const result = await getCalendarOverview({ viewerId: owner }, { now });
  assert.equal(result.today.onLeaveCount, 1);
  assert.equal(result.upcoming.from, '2028-02-02'); assert.equal(result.upcoming.to, '2028-03-02');
  assert.equal(result.upcoming.employeeCount, 1);
  assert.deepEqual(result.upcoming.days.map(day => day.date), ['2028-02-02', '2028-02-03']);
});

test('overview crosses year boundaries and handles empty data honestly', async t => {
  const state = setup(t); state.rows = [];
  const result = await getCalendarOverview({ viewerId: owner }, { now: new Date('2027-12-31T18:30:00Z') });
  assert.equal(result.today.date, '2028-01-01'); assert.equal(result.upcoming.to, '2028-01-31');
  assert.equal(result.upcoming.employeeCount, 0); assert.deepEqual(result.upcoming.days, []);
});

test('overview rejects all query filters', async () => {
  await assert.rejects(getCalendarOverview({ viewerId: owner, query }), error => error.statusCode === 400);
});

test('stored viewer permissions apply even when no Leave exists', async t => {
  const state = setup(t); state.rows = [];
  for (const viewerId of [disabled, pending]) await assert.rejects(month(viewerId), error => error.statusCode === 403);
  await assert.rejects(month('100000000000000000000099'), error => error.statusCode === 404);
});

test('request and holiday limits fail explicitly rather than truncating', async t => {
  const state = setup(t); state.rows = Array.from({ length: 5001 }, () => request());
  await assert.rejects(month(), error => error.statusCode === 413);
  state.rows = []; state.holidays = Array.from({ length: 1001 }, () => ({ name: 'Holiday', date: '2028-02-01', officeClosed: false }));
  await assert.rejects(month(), error => error.statusCode === 413);
});

test('expanded date limit fails before a partial Calendar is returned', async t => {
  const state = setup(t); state.rows = [];
  for (let i = 10; i < 38; i++) {
    const id = String(i).padStart(24, '0');
    state.people.set(id, { _id: id, fullName: 'Person ' + i, role: 'employee', status: 'active' });
    state.rows.push(request(id, '2028-01-01', '2028-12-31'));
  }
  await assert.rejects(month(owner, { from: '2028-01-01', to: '2028-12-31' }), error => error.statusCode === 413);
});

test('audience and response byte limits fail explicitly', async t => {
  const state = setup(t);
  for (let i = 10; i < 5010; i++) {
    const id = String(i).padStart(24, '0');
    state.people.set(id, { _id: id, fullName: 'Person', role: 'employee', status: 'active' });
  }
  await assert.rejects(month(), error => error.statusCode === 413);
  for (const id of [...state.people.keys()]) if (![owner, admin, disabled, pending].includes(id)) state.people.delete(id);
  state.people.get(owner).fullName = '名'.repeat(30000);
  state.rows = [request(owner, '2028-02-01', '2028-02-29')];
  await assert.rejects(month(), error => error.statusCode === 413);
});

test('empty audience still returns holiday and zero-date groups after authorization', async t => {
  const state = setup(t); state.people.get(owner).status = 'disabled';
  const result = await month(admin);
  // Admin retains disabled employees; remove employee identities entirely for a genuine empty audience.
  assert.equal(result.days[0].onLeaveCount, 2);
  state.people.delete(owner); state.people.delete(disabled); state.people.delete(pending);
  const empty = await month(admin); assert.ok(empty.days.every(day => day.onLeaveCount === 0));
});

test('HTTP APIs require valid sessions and enforce stored account/role permissions', async t => {
  const state = setup(t);
  for (const path of ['', '/overview']) {
    await http(path, undefined, 401); await http(path, 'hrms_session=invalid', 401);
    await http(path, state.cookie(disabled), 403); await http(path, state.cookie(pending), 403);
  }
  state.people.get(owner).role = 'unexpected'; await http('', state.cookie(owner), 403);
  state.people.get(owner).role = 'employee'; state.revoked = true; await http('', state.cookie(owner), 401);
});

test('HTTP success, invalid query and database failure use safe response envelopes', async t => {
  const state = setup(t); const cookie = state.cookie(owner);
  const result = await http('?from=2028-02-01&to=2028-02-29', cookie);
  assert.equal(result.days[0].onLeaveCount, 1);
  const overview = await http('/overview', cookie);
  assert.equal(overview.timezone, 'Asia/Kolkata');
  await http('/overview?from=2028-02-01', cookie, 400);
  await http('?from=2028-02-01&from=2028-02-02&to=2028-02-29', cookie, 400);
  state.fail = true; await http('?from=2028-02-01&to=2028-02-29', cookie, 500);
});
