import assert from 'node:assert/strict';
import { once } from 'node:events';
import { before, after, test } from 'node:test';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import { Employee } from '../src/modules/employees/employee.model.js';
import { Leave } from '../src/modules/leave/leave.model.js';
import { Holiday } from '../src/modules/holidays/holiday.model.js';
import { Department } from '../src/modules/organizations/organizations.model.js';
import { getTodayIST } from '../src/utils/dates.js';

// Real app, JWT verification and account checks; all database calls stay simulated.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/hrms_test';
process.env.CLIENT_ORIGIN = 'http://localhost:5173';
process.env.JWT_SECRET = 'a'.repeat(64);

const { default: app } = await import('../src/app.js');
const { AuthSession } = await import('../src/modules/auth/auth.model.js');
const { issueSessionTokens } = await import('../src/modules/auth/auth.session.js');
const employeeId = '100000000000000000000001';
const requestId = '500000000000000000000001';
const holidayId = '600000000000000000000001';
const origin = 'http://localhost:5173';
const endpoints = [
  ['GET', '/leave/balance/me'], ['POST', '/leave/requests'],
  ['GET', '/leave/requests/me'], ['GET', '/leave/requests'],
  ['GET', `/leave/requests/${requestId}`], ['PATCH', `/leave/requests/${requestId}/decision`],
  ['PATCH', `/leave/requests/${requestId}/cancel`], ['GET', '/leave/usage/me'],
  ['GET', '/holidays'], ['POST', '/holidays'],
  ['PATCH', `/holidays/${holidayId}`], ['DELETE', `/holidays/${holidayId}`],
];
let server;
let baseUrl;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;
});

after(() => new Promise((resolve) => {
  server.close(resolve);
  server.closeAllConnections();
}));

function query(value) {
  const result = Promise.resolve(value);
  for (const method of ['select', 'sort', 'session']) result[method] = () => result;
  result.lean = () => result;
  return result;
}

function setup(t, role = 'employee') {
  const state = {
    employee: { _id: employeeId, fullName: 'Alex Example', email: 'alex@example.test',
      role, status: 'active', joinDate: '2020-01-01', passwordVersion: 0 },
    session: { _id: '700000000000000000000001', employeeId, passwordVersion: 0,
      refreshGeneration: 0, expiresAt: new Date(Date.now() + 60_000) },
  };
  state.cookie = `hrms_session=${issueSessionTokens(state.session, 0).accessToken}`;
  t.mock.method(AuthSession, 'findOne', (filter) => {
    assert.equal(filter.employeeId, employeeId);
    return query(state.session);
  });
  t.mock.method(Employee, 'findById', (id) => {
    assert.equal(id.toString(), employeeId);
    return query(state.employee);
  });
  return state;
}

async function request(method, path, cookie, body, headers = {}) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(cookie ? { Cookie: cookie } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test('all twelve mounted Leave/Holiday endpoints require a login cookie', async () => {
  for (const [method, path] of endpoints) {
    const response = await request(method, path);
    assert.equal(response.status, 401, `${method} ${path}`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await response.json()).message, 'Authentication required');
  }
});

test('invalid, expired, revoked and password-invalidated sessions cannot reach either module', async (t) => {
  const state = setup(t);
  const expired = issueSessionTokens({ ...state.session, expiresAt: new Date(Date.now() - 1000) }, 0);
  const validCookie = state.cookie;
  for (const scenario of ['invalid', 'expired', 'revoked', 'password-changed', 'disabled']) {
    state.session = scenario === 'revoked' ? null : {
      passwordVersion: scenario === 'password-changed' ? 1 : 0,
    };
    state.employee.status = scenario === 'disabled' ? 'disabled' : 'active';
    const cookie = scenario === 'invalid' ? 'hrms_session=invalid'
      : scenario === 'expired' ? `hrms_session=${expired.accessToken}` : validCookie;
    for (const path of ['/leave/balance/me', '/holidays']) {
      const response = await request('GET', path, cookie);
      assert.equal(response.status, scenario === 'disabled' ? 403 : 401, `${scenario} ${path}`);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      await response.arrayBuffer();
    }
  }
});

test('authenticated employee reads own balance, history, usage and holidays through the main app', async (t) => {
  const { cookie } = setup(t);
  t.mock.method(Leave, 'find', (filter) => {
    assert.equal(filter.employeeId, employeeId);
    return query([]);
  });
  t.mock.method(Leave, 'aggregate', async (pipeline) => {
    assert.equal(pipeline[0].$match.employeeId.toString(), employeeId);
    return [{ items: [], statusCounts: [] }];
  });
  t.mock.method(Holiday, 'find', () => query([]));
  for (const path of ['/leave/balance/me', '/leave/requests/me', '/leave/usage/me', '/holidays']) {
    // Browser GETs often send Sec-Fetch-Site without Origin; they must still work.
    const response = await request('GET', path, cookie, undefined, { 'Sec-Fetch-Site': 'same-origin' });
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await response.json()).success, true);
  }
});

test('stored roles deny employee Admin actions and Admin employee-only Leave actions', async (t) => {
  const state = setup(t);
  const adminOnly = [endpoints[3], endpoints[5], ...endpoints.slice(9)];
  for (const [method, path] of adminOnly) {
    const response = await request(method, path, state.cookie);
    assert.equal(response.status, 403, path);
    await response.arrayBuffer();
  }
  state.employee.role = 'admin';
  for (const index of [0, 1, 2, 6, 7]) {
    const [method, path] = endpoints[index];
    const response = await request(method, path, state.cookie);
    assert.equal(response.status, 403, path);
    await response.arrayBuffer();
  }
});

test('all module mutations reject untrusted or missing browser origins before any write', async (t) => {
  const { cookie } = setup(t, 'admin');
  const mutation = t.mock.method(mongoose.connection, 'transaction', () => {
    throw new Error('Must not start a transaction');
  });
  const create = t.mock.method(Holiday, 'create', () => { throw new Error('Must not write'); });
  for (const [method, path] of endpoints.filter(([method]) => method !== 'GET')) {
    for (const headers of [{ Origin: 'https://unrelated.example' }, { 'Sec-Fetch-Site': 'same-origin' }]) {
      const response = await request(method, path, cookie, {}, headers);
      assert.equal(response.status, 403, `${method} ${path}`);
      assert.equal((await response.json()).message, 'Origin is not allowed');
    }
  }
  assert.equal(mutation.mock.callCount(), 0);
  assert.equal(create.mock.callCount(), 0);
});

test('authenticated Admin reviews Leave and creates, patches and deletes a holiday', async (t) => {
  const { cookie } = setup(t, 'admin');
  t.mock.method(Leave, 'aggregate', async () => [{ items: [], statusCounts: [] }]);
  t.mock.method(Holiday, 'init', async () => {});
  const holiday = { _id: holidayId, name: 'Example closure', date: '2026-12-25', officeClosed: true, __v: 4 };
  t.mock.method(Holiday, 'create', async (input) => ({ ...holiday, ...input }));
  t.mock.method(Holiday, 'findByIdAndUpdate', (id, update) => {
    assert.equal(id, holidayId);
    return query({ ...holiday, ...update.$set });
  });
  t.mock.method(Holiday, 'findByIdAndDelete', (id) => {
    assert.equal(id, holidayId);
    return query({ _id: id });
  });
  const review = await request('GET', '/leave/requests', cookie);
  assert.equal(review.status, 200);
  assert.deepEqual((await review.json()).data, []);
  for (const [method, path, body, status] of [
    ['POST', '/holidays', { name: holiday.name, date: holiday.date, officeClosed: true }, 201],
    ['PATCH', `/holidays/${holidayId}`, { officeClosed: false }, 200],
    ['DELETE', `/holidays/${holidayId}`, undefined, 200],
  ]) {
    const response = await request(method, path, cookie, body, { Origin: origin });
    assert.equal(response.status, status);
    const result = await response.json();
    assert.equal(result.success, true);
    assert.equal(Object.hasOwn(result.data, '__v'), false);
  }
});

test('authenticated Leave details preserve owner scoping and Admin access', async (t) => {
  const state = setup(t);
  let ownsRequest = true;
  t.mock.method(Leave, 'findOne', (filter) => {
    if (state.employee.role === 'employee') assert.equal(filter.employeeId, employeeId);
    else assert.equal(filter.employeeId, undefined);
    return query(ownsRequest || state.employee.role === 'admin' ? {
      _id: requestId, employeeId, type: 'paid', status: 'pending', reason: 'Example',
      startDate: '2026-12-07', endDate: '2026-12-07', days: 1, __v: 3,
    } : null);
  });
  const own = await request('GET', `/leave/requests/${requestId}`, state.cookie);
  assert.equal(own.status, 200);
  assert.equal(Object.hasOwn((await own.json()).data, '__v'), false);
  ownsRequest = false;
  const denied = await request('GET', `/leave/requests/${requestId}`, state.cookie);
  assert.equal(denied.status, 404);
  assert.equal((await denied.json()).data, undefined);
  state.employee.role = 'admin';
  const admin = await request('GET', `/leave/requests/${requestId}`, state.cookie);
  assert.equal(admin.status, 200);
  assert.equal((await admin.json()).data.employee._id, employeeId);
});

test('employee cancellation passes trusted and non-browser origin checks using cookie identity', async (t) => {
  const { cookie } = setup(t);
  t.mock.method(mongoose.connection, 'transaction', async (callback) => callback({}));
  t.mock.method(Employee, 'findOneAndUpdate', (filter) => {
    assert.equal(filter._id, employeeId);
    return query({ role: 'employee', status: 'active' });
  });
  t.mock.method(Leave, 'findOneAndUpdate', (filter) => {
    assert.deepEqual(filter, { _id: requestId, employeeId, status: 'pending' });
    return query({ _id: requestId, status: 'cancelled' });
  });
  for (const headers of [{ Origin: origin }, {}]) {
    const response = await request('PATCH', `/leave/requests/${requestId}/cancel`, cookie, undefined, headers);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.status, 'cancelled');
  }
});

test('employee submits Leave through registered Department/Holiday sources with a safe response', async (t) => {
  const state = setup(t);
  const date = new Date(`${getTodayIST()}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 14);
  while (date.getUTCDay() !== 1) date.setUTCDate(date.getUTCDate() + 1);
  const startDate = date.toISOString().slice(0, 10);
  const departmentId = '300000000000000000000001';
  state.employee.department = departmentId;
  t.mock.method(mongoose.connection, 'transaction', async (callback) => callback({}));
  t.mock.method(Employee, 'findOneAndUpdate', (filter) => {
    assert.equal(filter._id, employeeId);
    return query(state.employee);
  });
  t.mock.method(Department, 'findById', (id) => {
    assert.equal(id, departmentId);
    return query({ workingDays: [1, 2, 3, 4, 5] });
  });
  t.mock.method(Holiday, 'find', () => query([]));
  t.mock.method(Leave, 'exists', () => query(null));
  t.mock.method(Leave, 'find', () => query([]));
  t.mock.method(Leave, 'create', async ([data]) => {
    assert.equal(data.employeeId, employeeId);
    return [new Leave({ ...data, __v: 7 })];
  });
  const response = await request('POST', '/leave/requests', state.cookie,
    { type: 'paid', startDate, endDate: startDate, reason: 'Personal commitment' }, { Origin: origin });
  assert.equal(response.status, 201);
  const { data } = await response.json();
  assert.equal(data.employeeId, employeeId);
  assert.equal(data.days, 1);
  assert.equal(data.status, 'pending');
  assert.equal(Object.hasOwn(data, '__v'), false);
});

test('Admin decision records the authenticated actor and cannot repeat a saved decision', async (t) => {
  const { cookie } = setup(t, 'admin');
  const targetId = '100000000000000000000002';
  const leave = { _id: requestId, employeeId: targetId, type: 'paid', status: 'pending',
    startDate: '2026-11-30', endDate: '2026-11-30', days: 1 };
  t.mock.method(mongoose.connection, 'transaction', async (callback) => callback({}));
  t.mock.method(Leave, 'findById', () => query(leave));
  t.mock.method(Employee, 'findOneAndUpdate', (filter) => {
    assert.equal(filter._id, targetId);
    return query({ role: 'employee', status: 'active', joinDate: '2020-01-01' });
  });
  t.mock.method(Leave, 'exists', () => query(null));
  t.mock.method(Leave, 'find', (filter) => {
    assert.equal(filter.employeeId, targetId);
    return query([]);
  });
  const write = t.mock.method(Leave, 'findOneAndUpdate', (filter, update) => {
    assert.deepEqual(filter, { _id: requestId, employeeId: targetId, status: 'pending' });
    assert.equal(update.$set.decidedBy, employeeId);
    Object.assign(leave, update.$set);
    return query(leave);
  });
  const path = `/leave/requests/${requestId}/decision`;
  const response = await request('PATCH', path, cookie, { decision: 'approved' }, { Origin: origin });
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.status, 'approved');
  assert.equal(data.decidedBy, employeeId);
  const repeated = await request('PATCH', path, cookie, { decision: 'approved' }, { Origin: origin });
  assert.equal(repeated.status, 409);
  await repeated.arrayBuffer();
  assert.equal(write.mock.callCount(), 1);
});

test('login-issued cookie reaches both modules and logout revokes that access', async (t) => {
  const state = setup(t);
  state.employee.passwordHash = await bcrypt.hash('Fictional-test-password', 10);
  t.mock.method(Employee, 'findOne', () => query(state.employee));
  t.mock.method(AuthSession.prototype, 'save', async function () { state.session = this; return this; });
  t.mock.method(Employee, 'updateOne', async () => ({ matchedCount: 1, modifiedCount: 1 }));
  t.mock.method(Employee, 'aggregate', async () => [{ hasSession: Boolean(state.session) }]);
  t.mock.method(AuthSession, 'deleteOne', async () => { state.session = null; return { deletedCount: 1 }; });
  t.mock.method(Leave, 'find', () => query([]));
  t.mock.method(Holiday, 'find', () => query([]));
  const login = await request('POST', '/auth/login', undefined,
    { email: state.employee.email, password: 'Fictional-test-password' }, { Origin: origin });
  assert.equal(login.status, 200);
  const cookie = login.headers.getSetCookie().find((value) => value.startsWith('hrms_session=')).split(';')[0];
  await login.arrayBuffer();
  for (const path of ['/leave/balance/me', '/holidays']) {
    const response = await request('GET', path, cookie);
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
  const logout = await request('POST', '/auth/logout', cookie, undefined, { Origin: origin });
  assert.equal(logout.status, 200);
  await logout.arrayBuffer();
  for (const path of ['/leave/balance/me', '/holidays']) {
    const response = await request('GET', path, cookie);
    assert.equal(response.status, 401);
    await response.arrayBuffer();
  }
});
