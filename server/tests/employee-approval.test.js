import assert from 'node:assert/strict';
import { test } from 'node:test';
import bcrypt from 'bcryptjs';
import { Types } from 'mongoose';
import { addEmployee, adminEmail, employeeEmail, employees, login, password, request, sessions, signupBody } from './helpers/api-test-fixture.js';

const approvalBody = { decision: 'approve', joinDate: '2024-02-29' };

function decide(id, status, cookies, body = approvalBody, requestOrigin) {
  return request(`/employees/${id}/approval`, status, { method: 'PATCH', cookies, body, requestOrigin });
}

test('signup stays pending until an Admin approves it, and login returns a safe account', async () => {
  addEmployee({ email: adminEmail, role: 'admin' });
  const signup = await request('/auth/signup', 201, { method: 'POST', body: { ...signupBody, joinDate: '2024-02-28' } });
  const { _id } = signup.json.data;
  const employee = employees.get(_id);
  assert.equal(employee.status, 'pending');
  assert.equal(employee.role, 'employee');
  assert.ok(await bcrypt.compare(password, employee.passwordHash));
  assert.equal(employee.confirmPassword, undefined);
  assert.equal(signup.setCookies.length, 0);
  const denied = await login(403);
  assert.equal(denied.setCookies.length, 0);
  assert.equal(sessions.size, 0);
  await request('/auth/signup', 409, { method: 'POST', body: signupBody });

  const admin = await login(200, adminEmail);
  for (let i = 0; i < 21; i++) addEmployee({ email: `pending-${i}@example.test`, status: 'pending' });
  const pending = await request('/employees/registrations?status=pending', 200, { cookies: admin.cookies });
  assert.equal(pending.json.data.length, 22);
  assert.equal(pending.json.pagination, undefined);
  assert.equal(pending.json.data[0]._id, _id);
  assert.equal(pending.json.data[0].passwordHash, undefined);
  assert.equal(pending.json.data[0].joinDate, '2024-02-28');
  for (const body of [{ decision: 'approve' }, { ...approvalBody, joinDate: '2025-02-29' }]) {
    const { json } = await decide(_id, 400, admin.cookies, body);
    assert.ok(json.errors.some(({ field }) => field === 'body.joinDate'));
    assert.equal(employee.status, 'pending');
    assert.equal(employee.joinDate, '2024-02-28');
  }
  const approved = await decide(_id, 200, admin.cookies);
  assert.equal(approved.json.data.status, 'active');
  assert.equal(approved.json.data.joinDate, '2024-02-29');
  assert.equal(employee.joinDate, '2024-02-29');
  await decide(_id, 409, admin.cookies, { ...approvalBody, joinDate: '2024-03-01' });
  assert.equal(employee.joinDate, '2024-02-29');

  const signedIn = await login(200);
  assert.equal(signedIn.setCookies.length, 2);
  assert.ok(signedIn.setCookies.every((cookie) => /; HttpOnly/i.test(cookie)));
  assert.equal(employee.isLoggedIn, true);
  await request('/auth/me', 401);
  const account = await request('/auth/me', 200, { cookies: signedIn.cookies });
  assert.deepEqual(account.json.data, {
    _id, fullName: signupBody.fullName, email: employeeEmail, role: 'employee', status: 'active',
  });
});

test('only an Admin can review registrations and only pending employees can be reviewed', async () => {
  addEmployee({ email: adminEmail, role: 'admin' });
  addEmployee();
  const pending = addEmployee({ email: 'pending@example.test', status: 'pending' });
  const employee = await login(200);
  const admin = await login(200, adminEmail);

  await request('/employees/registrations', 403, { cookies: employee.cookies });
  await decide(pending._id, 403, employee.cookies);
  await decide(pending._id, 403, admin.cookies, approvalBody, 'https://unrelated.example');
  await decide(pending._id, 400, admin.cookies, { decision: 'unknown' });
  await decide(new Types.ObjectId(), 404, admin.cookies);
  await decide(pending._id, 400, admin.cookies, { ...approvalBody, decision: 'reject' });
  assert.equal(pending.status, 'pending');
  assert.equal((await decide(pending._id, 200, admin.cookies, { decision: 'reject' })).json.data.status, 'rejected');
  await login(403, pending.email);
});
