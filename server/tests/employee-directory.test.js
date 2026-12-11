import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addEmployee, adminEmail, employees, login, matches, organizationOptions, request } from './helpers/api-test-fixture.js';
import { Employee } from '../src/modules/employees/employee.model.js';
import { Company, Department, Designation } from '../src/modules/organizations/organizations.model.js';

test('directory pages and searches allowed active employees without disclosing private fields', async ({ mock }) => {
  const [company, department, designation] = organizationOptions.map(({ record }) => record._id);
  const otherCompany = await Company.create({ name: 'Other Company' });
  const otherDepartment = await Department.create({ name: 'Field Office', workingDays: [1, 2, 3, 4, 5, 6] });
  const otherDesignation = await Designation.create({ name: 'Accountant' });
  const common = { company, department, designation };
  const viewer = addEmployee({ ...common, fullName: 'Alpha' });
  const coworker = addEmployee({ ...common, fullName: 'Beta [Test]', email: 'beta-private@example.test',
    phone: '9876543210', dateOfBirth: '2000-01-01', joinDate: '2024-01-01',
    profilePhoto: { storageKey: 'cld:v1:test:profilePhoto:00000000-0000-4000-8000-000000000001' } });
  const colleague = addEmployee({ ...common, fullName: 'Gamma', email: 'gamma@example.test',
    department: otherDepartment._id, designation: otherDesignation._id });
  const outside = addEmployee({ ...common, fullName: 'Omega', email: 'omega@example.test', company: otherCompany._id });
  for (const status of ['pending', 'disabled', 'rejected']) {
    addEmployee({ ...common, status, email: `${status}@example.test` });
  }
  addEmployee({ email: adminEmail, role: 'admin' });
  mock.method(Employee, 'countDocuments', async (filter) => [...employees.values()].filter((entry) => matches(entry, filter)).length);
  mock.method(Designation, 'distinct', async (field, filter) => {
    assert.equal(field, '_id');
    return [...organizationOptions[2].records.values()].filter((entry) => matches(entry, filter)).map(({ _id }) => _id);
  });

  const url = '/employees';
  await request(url, 401);
  const { cookies } = await login(200);
  const admin = await login(200, adminEmail);
  const first = (await request(`${url}?limit=2`, 200, { cookies })).json;
  assert.deepEqual(first.pagination, { page: 1, limit: 2, total: 3, totalPages: 2 });
  assert.deepEqual(first.data.map(({ _id }) => _id), [viewer._id, coworker._id]);
  assert.deepEqual(first.data[1], {
    _id: coworker._id, fullName: coworker.fullName,
    company: { _id: company, name: organizationOptions[0].record.name },
    department: { _id: department, name: organizationOptions[1].record.name },
    designation: { _id: designation, name: organizationOptions[2].record.name },
    profilePhoto: `/api/employees/${coworker._id}/photo`,
  });
  for (const [params, expected] of [
    ['page=2&limit=2', [colleague._id]], [`department=${department}`, [viewer._id, coworker._id]],
    ['search=accountant', [colleague._id]], ['search=%5Btest%5D', [coworker._id]],
    ['search=beta-private%40example.test', []], ['search=Omega', []],
  ]) {
    const { json } = await request(`${url}?${params}`, 200, { cookies });
    assert.deepEqual(json.data.map(({ _id }) => _id), expected);
  }
  const crossCompany = await request(`${url}?search=Omega`, 200, { cookies: admin.cookies });
  assert.equal(crossCompany.json.data[0]._id, outside._id);
  for (const query of ['department=bad', 'page=0', 'limit=101', 'page=1&page=2', `company=${otherCompany._id}`]) {
    await request(`${url}?${query}`, 400, { cookies });
  }
});
