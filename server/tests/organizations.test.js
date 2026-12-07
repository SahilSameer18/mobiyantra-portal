import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Types } from 'mongoose';
import { addEmployee, adminEmail, login, organizationOptions, request, signupBody } from './helpers/api-test-fixture.js';

test('public organization lookups return signup labels and IDs', async () => {
  for (const { route, record } of organizationOptions) {
    const { json } = await request(`/organizations/${route}`, 200);
    assert.deepEqual(json.data, [{ _id: record._id, name: record.name }]);
  }
});

test('organization maintenance requires an Admin session and a trusted origin', async () => {
  addEmployee();
  addEmployee({ email: adminEmail, role: 'admin' });
  const employee = await login(200);
  const admin = await login(200, adminEmail);
  for (const { route, record } of organizationOptions) {
    const path = `/organizations/${route}`;
    await request(path, 401, { method: 'POST', body: { name: record.name } });
    await request(`${path}/${record._id}`, 403, {
      method: 'PATCH', body: { isActive: false }, cookies: employee.cookies,
    });
    await request(`${path}/${record._id}`, 403, { method: 'DELETE', cookies: employee.cookies });
    await request(path, 403, {
      method: 'POST', body: { name: record.name }, cookies: admin.cookies, requestOrigin: 'https://unrelated.example',
    });
  }
});

test('Admin creates, updates and deactivates organization options', async () => {
  addEmployee({ email: adminEmail, role: 'admin' });
  const { cookies } = await login(200, adminEmail);
  const companies = '/organizations/companies';
  const departments = '/organizations/departments';
  const designations = '/organizations/designations';
  const create = (path, status, body) => request(path, status, { method: 'POST', cookies, body });
  const edit = (path, id, status, body) => request(`${path}/${id}`, status, { method: 'PATCH', cookies, body });
  await create(companies, 409, { name: organizationOptions[0].record.name });
  const company = (await create(companies, 201, { name: 'New Company' })).json.data;
  const department = (await create(departments, 201, { name: 'Quality Assurance' })).json.data;
  assert.deepEqual(department.workingDays, [1, 2, 3, 4, 5, 6]);
  const designation = (await create(designations, 201, { name: 'QA Engineer' })).json.data;
  const renamed = await edit(designations, designation._id, 200, { name: 'Test Engineer' });
  assert.equal(renamed.json.data.name, 'Test Engineer');
  await edit(companies, company._id, 409, { name: organizationOptions[0].record.name });
  assert.equal((await edit(companies, company._id, 200, { name: 'Renamed Company' })).json.data.name, 'Renamed Company');
  for (const [path, record] of [[companies, company], [departments, department], [designations, designation]]) {
    const inactive = await edit(path, record._id, 200, { isActive: false });
    assert.equal(inactive.json.data._id, record._id);
    assert.equal(inactive.json.data.isActive, false);
    const { json } = await request(path, 200);
    assert.ok(json.data.every(({ _id }) => _id !== record._id));
    assert.equal((await edit(path, record._id, 200, { isActive: true })).json.data.isActive, true);
  }
});

test('Admin permanently deletes only unused organization options', async () => {
  addEmployee({ email: adminEmail, role: 'admin' });
  await request('/auth/signup', 201, { method: 'POST', body: signupBody });
  const { cookies } = await login(200, adminEmail);

  for (const { route, record } of organizationOptions) {
    const path = `/organizations/${route}`;
    const used = `${path}/${record._id}`;
    await request(used, 409, { method: 'DELETE', cookies });
    await request(used, 200, { method: 'PATCH', cookies, body: { isActive: false } });
    await request(used, 409, { method: 'DELETE', cookies });

    const { json } = await request(path, 201, { method: 'POST', cookies, body: { name: 'Unused option' } });
    const unused = `${path}/${json.data._id}`;
    await request(unused, 403, { method: 'DELETE', cookies, requestOrigin: 'https://unrelated.example' });
    await request(unused, 200, { method: 'DELETE', cookies });
    await request(unused, 404, { method: 'DELETE', cookies });
  }
});

test('Admin maintenance validates IDs and weekdays and preserves existing schedules', async () => {
  addEmployee({ email: adminEmail, role: 'admin' });
  const { cookies } = await login(200, adminEmail);
  const path = '/organizations/departments';
  for (const workingDays of [[0, 8], [1, 1], [1, 2, 3, 4, 5]]) {
    await request(path, 400, { method: 'POST', cookies, body: { name: 'Quality Assurance', workingDays } });
  }
  const { json } = await request(path, 201, { method: 'POST', cookies, body: { name: 'Quality Assurance' } });
  const edit = (id, status, body) => request(`${path}/${id}`, status, { method: 'PATCH', cookies, body });
  await edit('bad-id', 400, { isActive: false });
  await edit(new Types.ObjectId(), 404, { isActive: false });
  await edit(json.data._id, 400, {});
  await edit(json.data._id, 409, { workingDays: [1, 2, 3, 4, 5], isActive: false });
  const unchanged = await edit(json.data._id, 200, { workingDays: [1, 2, 3, 4, 5, 6] });
  assert.equal(unchanged.json.data.isActive, true);
});
