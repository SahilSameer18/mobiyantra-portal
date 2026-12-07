import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Types } from 'mongoose';
import { Department, Designation } from '../src/modules/organizations/organizations.model.js';
import { addEmployee, adminEmail, login, organizationOptions, request, signupBody } from './helpers/api-test-fixture.js';

test('employees read only their own profile with organization labels and safe fields', async () => {
  const employee = addEmployee({
    company: signupBody.company, department: signupBody.department, designation: signupBody.designation,
    phone: signupBody.phone, dateOfBirth: signupBody.dateOfBirth, gender: signupBody.gender, joinDate: '2026-01-05',
    profilePhoto: { storageKey: 'private-photo.png' }, passwordReset: { tokenHash: 'private-reset-hash' },
  });
  addEmployee({ email: adminEmail, role: 'admin' });
  await request('/employees/me', 401);
  const admin = await login(200, adminEmail);
  await request('/employees/me', 403, { cookies: admin.cookies });

  const { cookies } = await login(200);
  const { json } = await request('/employees/me', 200, { cookies });
  assert.deepEqual(json.data, {
    _id: employee._id, fullName: employee.fullName, email: employee.email, role: 'employee', status: 'active',
    phone: employee.phone, dateOfBirth: employee.dateOfBirth, gender: employee.gender, joinDate: employee.joinDate,
    workMode: 'office', profilePhoto: null,
    ...Object.fromEntries(organizationOptions.map(({ field, record: { _id, name } }) => [field, { _id, name }])),
  });
});

test('employee profile edit saves personal fields and active dropdown selections atomically', async () => {
  const employee = addEmployee({ phone: signupBody.phone, department: signupBody.department });
  const other = addEmployee({ email: 'other@example.test', fullName: 'Other Employee' });
  const newDepartment = await Department.create({ name: 'QA' });
  const newDesignation = await Designation.create({ name: 'QA Engineer' });
  const inactiveDesignation = await Designation.create({ name: 'Retired Title', isActive: false });
  const { cookies } = await login(200);
  const patch = (status, body, requestOrigin) => request('/employees/me', status, {
    method: 'PATCH', cookies, body, requestOrigin,
  });
  await patch(403, { fullName: 'Blocked' }, 'https://unrelated.example');
  await patch(400, {});
  await patch(400, { dateOfBirth: '2025-02-29' });
  await patch(400, { phone: '123' });
  for (const body of [
    { _id: other._id }, { company: signupBody.company }, { joinDate: '2026-01-05' },
    { role: 'admin' }, { status: 'disabled' }, { email: other.email },
  ]) {
    await patch(400, { fullName: 'Blocked', ...body });
  }
  await patch(400, { department: 'QA' });
  await patch(400, { department: new Types.ObjectId().toString() });
  await patch(400, { department: newDepartment._id, designation: inactiveDesignation._id });
  assert.equal(employee.fullName, 'Test Employee');
  assert.equal(employee.department, signupBody.department);
  const allowed = { fullName: 'Updated Employee', phone: '9876543211', dateOfBirth: '2000-02-29', gender: 'other' };
  const result = await patch(200, {
    ...allowed, fullName: '  Updated Employee  ', department: newDepartment._id, designation: newDesignation._id,
  });
  for (const [field, value] of Object.entries(allowed)) {
    assert.equal(result.json.data[field], value);
    assert.equal(employee[field], value);
  }
  const saved = await request('/employees/me', 200, { cookies });
  for (const [field, { _id, name }] of [['department', newDepartment], ['designation', newDesignation]]) {
    assert.deepEqual(result.json.data[field], { _id, name });
    assert.deepEqual(saved.json.data[field], { _id, name });
    assert.equal(employee[field], _id);
  }
  assert.equal(other.fullName, 'Other Employee');
});
