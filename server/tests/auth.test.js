import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addEmployee, deliveries, employeeEmail, login, origin, request, sessions, signupBody } from './helpers/api-test-fixture.js';

const { hashToken, readRefreshClaims, readSessionClaims } = await import('../src/modules/auth/auth.session.js');
const { validateSignup } = await import('../src/modules/auth/auth.validation.js');

test('wrong passwords and disabled accounts do not create sessions', async () => {
  const employee = addEmployee();
  assert.equal((await login(401, employeeEmail, 'wrong-password')).setCookies.length, 0);
  const { cookies } = await login(200);
  employee.status = 'disabled';
  assert.equal((await login(403)).setCookies.length, 0);
  await request('/auth/me', 403, { cookies });
  await request('/auth/refresh', 401, { method: 'POST', cookies });
  assert.equal(sessions.size, 1);
});

test('refresh rotates both tokens and replay revokes the affected session', async () => {
  const employee = addEmployee();
  const firstLogin = await login(200);
  const secondLogin = await login(200);
  const first = readRefreshClaims(firstLogin.cookies.hrms_refresh);
  const result = await request('/auth/refresh', 200, { method: 'POST', cookies: firstLogin.cookies });
  const rotated = readRefreshClaims(result.cookies.hrms_refresh);
  assert.equal(rotated.sid, first.sid);
  assert.equal(rotated.exp, first.exp);
  assert.equal(rotated.generation, first.generation + 1);
  assert.notEqual(result.cookies.hrms_session, firstLogin.cookies.hrms_session);
  assert.equal(sessions.get(first.sid).refreshTokenHash, hashToken(result.cookies.hrms_refresh));

  await request('/auth/refresh', 401, { method: 'POST', cookies: firstLogin.cookies });
  assert.equal(sessions.has(first.sid), false);
  await request('/auth/me', 401, { cookies: result.cookies });
  await request('/auth/me', 200, { cookies: secondLogin.cookies });
  assert.equal(employee.isLoggedIn, true);
});

test('logout clears cookies and revokes only the current login', async () => {
  const employee = addEmployee();
  const first = await login(200);
  const second = await login(200);
  const result = await request('/auth/logout', 200, { method: 'POST', cookies: first.cookies });
  assert.deepEqual(result.cookies, { hrms_session: '', hrms_refresh: '' });
  await request('/auth/me', 401, { cookies: first.cookies });
  await request('/auth/refresh', 401, { method: 'POST', cookies: first.cookies });
  assert.equal(employee.isLoggedIn, true);

  await request('/auth/logout', 200, { method: 'POST', cookies: { hrms_refresh: second.cookies.hrms_refresh } });
  await request('/auth/me', 401, { cookies: second.cookies });
  assert.equal(employee.isLoggedIn, false);
});

test('expired database sessions cannot access protected routes or refresh', async () => {
  addEmployee();
  const { cookies } = await login(200);
  const { sid } = readSessionClaims(cookies.hrms_session);
  sessions.get(sid).expiresAt = new Date(Date.now() - 1000);
  await request('/auth/me', 401, { cookies });
  await request('/auth/refresh', 401, { method: 'POST', cookies });
});

test('password recovery delivers a single-use link and resets all earlier sessions', async () => {
  const employee = addEmployee();
  const first = await login(200);
  const second = await login(200);
  const fakeEmail = await request('/auth/forgot-password', 202, { method: 'POST', body: { email: 'unknown@example.test' } });
  const realEmail = await request('/auth/forgot-password', 202, { method: 'POST', body: { email: employeeEmail } });
  assert.deepEqual(realEmail.json, fakeEmail.json);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].to, employeeEmail);
  const link = new URL(deliveries[0].text.match(/https?:\/\/\S+/)[0]);
  const token = new URLSearchParams(link.hash.slice(1)).get('token');
  assert.equal(link.origin, origin);
  assert.equal(link.pathname, '/reset-password');
  assert.equal(employee.passwordReset.tokenHash, hashToken(token));
  assert.notEqual(employee.passwordReset.tokenHash, token);

  const newPassword = 'Reset-test-password-2027';
  const reset = (value, status) => request('/auth/reset-password', status, {
    method: 'POST', body: { token: value, password: newPassword, confirmPassword: newPassword },
  });
  await reset('not-a-token', 400);
  await reset('00'.repeat(32), 400);
  const expiry = employee.passwordReset.expiresAt;
  employee.passwordReset.expiresAt = new Date(Date.now() - 1000);
  await reset(token, 400);
  assert.equal(employee.passwordVersion, 0);
  employee.passwordReset.expiresAt = expiry;

  const result = await reset(token, 200);
  assert.deepEqual(result.cookies, { hrms_session: '', hrms_refresh: '' });
  assert.equal(employee.passwordVersion, 1);
  assert.equal(employee.passwordReset, undefined);
  assert.equal(employee.isLoggedIn, false);
  await reset(token, 400);
  for (const { cookies } of [first, second]) {
    await request('/auth/me', 401, { cookies });
    await request('/auth/refresh', 401, { method: 'POST', cookies });
  }
  await login(401);
  await login(200, employeeEmail, newPassword);
});

test('signup DOB changes at midnight in India', (context) => {
  const input = { ...signupBody, dateOfBirth: '2027-01-01' };
  context.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-31T18:29:59.999Z') });
  const isDobError = (error) => error.errors?.some(({ field }) => field === 'dateOfBirth');
  assert.throws(() => validateSignup(input), isDobError);
  context.mock.timers.tick(1);
  assert.equal(validateSignup(input).dateOfBirth, '2027-01-01');
  assert.throws(() => validateSignup({ ...input, dateOfBirth: '2027-01-02' }), isDobError);
  assert.throws(() => validateSignup({ ...input, dateOfBirth: '2026-02-29' }), isDobError);
});
