import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose, { Types } from 'mongoose';
import { addEmployee, adminEmail, login, organizationOptions, request } from './helpers/api-test-fixture.js';
import { Employee } from '../src/modules/employees/employee.model.js';
import { Attendance } from '../src/modules/attendance/attendance.model.js';
import { Leave } from '../src/modules/leave/leave.model.js';
import { Company, Department, Designation } from '../src/modules/organizations/organizations.model.js';

test('Admin employment edits validate options and atomically protect historical records', async ({ mock }) => {
  const [company, department, designation] = organizationOptions.map(({ record }) => record._id);
  const employee = addEmployee({ company, department, designation, joinDate: '2024-01-01' });
  const admin = addEmployee({ email: adminEmail, role: 'admin' });
  const pending = addEmployee({ email: 'pending@example.test', status: 'pending' });
  const newCompany = await Company.create({ name: 'New company' });
  const newDepartment = await Department.create({ name: 'New department' });
  const newDesignation = await Designation.create({ name: 'New designation' });
  const inactive = await Designation.create({ name: 'Inactive designation', isActive: false });
  const session = {};
  const transaction = mock.method(mongoose.connection, 'transaction', async (work) => {
    const snapshot = { ...employee };
    try { return await work(session); } catch (error) {
      Object.assign(employee, snapshot);
      throw error;
    }
  });
  let hasLeave = true;
  let hasAttendance = false;
  mock.method(Leave, 'exists', (filter) => ({ session: async (selectedSession) => {
    assert.equal(selectedSession, session);
    assert.equal(filter.employeeId, employee._id);
    assert.deepEqual(filter.status, { $in: ['pending', 'approved'] });
    return hasLeave;
  } }));
  mock.method(Attendance, 'exists', () => ({ session: async () => hasAttendance }));

  const ownLogin = await login(200);
  const { cookies } = await login(200, adminEmail);
  const change = (status, body, options = {}) => request(`/employees/${options.id ?? employee._id}/employment`, status, {
    method: 'PATCH', body, cookies, ...options,
  });
  await change(401, { designation }, { cookies: {} });
  await change(403, { designation }, { cookies: ownLogin.cookies });
  await change(403, { designation }, { requestOrigin: 'https://untrusted.example' });
  for (const invalid of [{}, { status: 'disabled' }, { company: 'bad' }, { joinDate: '2025-02-29' }, { joinDate: '9999-01-01' }]) {
    await change(400, invalid);
  }
  await change(400, { company }, { id: 'bad-id' });
  await change(404, { company }, { id: new Types.ObjectId() });
  await change(404, { company }, { id: admin._id });
  await change(409, { company }, { id: pending._id });
  await change(400, { designation: inactive._id });
  await change(400, { company: new Types.ObjectId().toString() });

  const newEmployment = { company: newCompany._id, department: newDepartment._id, designation: newDesignation._id, joinDate: '2024-02-29' };
  await change(409, newEmployment);
  assert.deepEqual([employee.company, employee.department, employee.designation, employee.joinDate], [company, department, designation, '2024-01-01']);
  const labelOnly = (await change(200, { designation: newDesignation._id })).json.data;
  assert.equal(labelOnly.designation, newDesignation._id);
  hasLeave = false;
  hasAttendance = true;
  await change(409, { department: newDepartment._id });
  await change(409, { joinDate: '2024-02-29' });
  hasAttendance = false;
  const saved = (await change(200, newEmployment)).json.data;
  assert.deepEqual(saved, { _id: employee._id, ...newEmployment, status: 'active' });
  const count = transaction.mock.callCount();
  assert.deepEqual((await change(200, newEmployment)).json.data, saved);
  assert.equal(transaction.mock.callCount(), count);

  const update = Employee.findOneAndUpdate;
  mock.method(Employee, 'findOneAndUpdate', (filter, changes, options) => {
    if (options?.session === session) employee.designation = designation;
    return update(filter, changes, options);
  });
  await change(409, { designation });
});
