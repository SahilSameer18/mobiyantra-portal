import assert from 'node:assert/strict';
import https from 'node:https';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import mongoose from 'mongoose';

Object.assign(process.env, {
  CLOUDINARY_CLOUD_NAME: 'test-cloud',
  CLOUDINARY_API_KEY: '12345',
  CLOUDINARY_API_SECRET: 'test-only',
});

const { addEmployee, adminEmail, login, matches, request, sendRequest } = await import('./helpers/api-test-fixture.js');
const { getStorageClient } = await import('../src/config/storage.js');
const { Employee } = await import('../src/modules/employees/employee.model.js');
const { FileOperation } = await import('../src/modules/storage/file-operation.model.js');

test('an active Employee or Admin can stream a private profile photo using login cookies', async ({ mock }) => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGVEAAAAASUVORK5CYII=', 'base64');
  const operationId = '00000000-0000-4000-8000-000000000001';
  const owner = addEmployee({ email: 'photo-owner@example.test', profilePhoto: {
    storageKey: `cld:v1:test:profilePhoto:${operationId}`, mimeType: 'image/png', sizeBytes: png.length,
  } });
  const employee = addEmployee();
  addEmployee({ email: adminEmail, role: 'admin' });

  const read = mock.method(https, 'get', (url, options, receive) => {
    assert.equal(url.searchParams.get('public_id'), `portal/test/profilePhoto/${operationId}`);
    const providerRequest = new PassThrough();
    const providerResponse = new PassThrough();
    providerResponse.statusCode = 200;
    providerResponse.headers = { 'content-type': 'image/png', 'content-length': String(png.length) };
    queueMicrotask(() => {
      receive(providerResponse);
      providerResponse.end(png);
    });
    return providerRequest;
  });

  const path = `/employees/${owner._id}/photo`;
  await request(path, 401);
  const viewer = await login(200);
  const admin = await login(200, adminEmail);
  await request('/employees/not-an-id/photo', 400, viewer);
  await request(`/employees/${employee._id}/photo`, 404, viewer);
  assert.equal(read.mock.callCount(), 0);

  for (const account of [viewer, admin]) {
    const response = await sendRequest(path, account);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Type'), 'image/png');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('Content-Disposition'), 'inline; filename="profile-photo.png"');
    assert.equal(response.headers.get('Location'), null);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  }

  employee.status = 'disabled';
  await request(path, 403, viewer);
  assert.equal(read.mock.callCount(), 2);
});

test('employees upload, replace and remove their own photo with recoverable cleanup', async ({ mock }) => {
  const owner = addEmployee();
  addEmployee({ email: adminEmail, role: 'admin' });
  const journal = new Map();
  const session = { inTransaction: () => true };
  mock.method(mongoose.connection, 'transaction', async (work) => {
    const snapshot = structuredClone(owner);
    const operations = structuredClone(journal);
    try { return await work(session); } catch (error) {
      for (const key of Object.keys(owner)) delete owner[key];
      Object.assign(owner, snapshot);
      journal.clear();
      for (const [id, row] of operations) journal.set(id, row);
      throw error;
    }
  });

  const findEmployee = Employee.findOne;
  mock.method(Employee, 'findOne', (filter) => {
    const query = findEmployee(filter);
    query.session = () => query;
    return query;
  });
  const updateEmployee = Employee.updateOne;
  mock.method(Employee, 'updateOne', async (filter, changes, options) => {
    if (!options?.session) return updateEmployee(filter, changes, options);
    assert.equal(options.session, session);
    if (!matches(owner, filter)) return { matchedCount: 0 };
    const { $set = {}, $inc = {} } = changes;
    Object.assign(owner, $set);
    owner.__v = (owner.__v ?? 0) + ($inc.__v ?? 0);
    return { matchedCount: 1 };
  });
  const findOperation = (filter) => [...journal.values()].find((operation) => Object.entries(filter).every(
    ([key, value]) => value?.$in ? value.$in.includes(operation[key]) : matches(operation, { [key]: value }),
  ));
  mock.method(FileOperation, 'create', async ([fields], options) => {
    assert.equal(options.session, session);
    const operation = new FileOperation(fields);
    await operation.validate();
    journal.set(fields._id, { ...fields });
  });
  mock.method(FileOperation, 'findOne', (filter) => ({
    select() { return this; },
    session() { return this; },
    async lean() { const row = findOperation(filter); return row && { ...row }; },
  }));
  mock.method(FileOperation, 'updateOne', async (filter, { $set, $inc }) => {
    const row = findOperation(filter);
    if (!row) return { matchedCount: 0 };
    Object.assign(row, $set);
    if ($inc) row.attempts = (row.attempts ?? 0) + $inc.attempts;
    return { matchedCount: 1 };
  });

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
  const storage = getStorageClient();
  let failedUpload = false;
  let failedDelete = false;
  const upload = mock.method(storage.uploader, 'upload_stream', (options, callback) => {
    const input = new PassThrough();
    const chunks = [];
    input.on('data', (chunk) => chunks.push(chunk));
    input.on('end', () => {
      assert.deepEqual(Buffer.concat(chunks), png);
      assert.equal(options.type, 'authenticated');
      if (failedUpload) return callback(new Error('Provider upload failed'));
      callback(null, { public_id: options.public_id, resource_type: 'image', type: 'authenticated', format: 'png', bytes: png.length });
    });
    return input;
  });
  const remove = mock.method(storage.uploader, 'destroy', (publicId, options, callback) => {
    assert.equal(options.type, 'authenticated');
    assert.notEqual(publicId.split('/').at(-1), owner.profilePhoto?.storageKey.split(':').at(-1));
    if (failedDelete) return callback(new Error('Provider deletion failed'));
    callback(null, { result: 'ok' });
  });
  mock.method(console, 'warn', () => {});

  const path = '/employees/me/photo';
  const form = (bytes = png) => {
    const body = new FormData();
    body.append('file', new Blob([bytes], { type: 'image/png' }), 'profile.png');
    return body;
  };
  await request(path, 401, { method: 'PUT', body: form() });
  const admin = await login(200, adminEmail);
  await request(path, 403, { method: 'PUT', body: form(), cookies: admin.cookies });
  await request(path, 403, { method: 'DELETE', cookies: admin.cookies });
  const { cookies } = await login(200);
  await request(path, 403, { method: 'PUT', body: form(), cookies, requestOrigin: 'https://untrusted.example' });
  await request(path, 400, { method: 'PUT', body: {}, cookies });
  await request(path, 413, { method: 'PUT', body: form(Buffer.alloc(2 * 1024 * 1024 + 1)), cookies });
  const forged = form();
  forged.append('employeeId', 'another-employee');
  await request(path, 400, { method: 'PUT', body: forged, cookies });
  assert.equal(upload.mock.callCount(), 0);

  const uploadAsOwner = (status) => request(path, status, { method: 'PUT', body: form(), cookies });
  const photoUrl = `/api/employees/${owner._id}/photo`;
  const saved = await uploadAsOwner(200);
  assert.deepEqual(saved.json.data, { profilePhoto: photoUrl });
  const original = [...journal.values()][0];
  assert.equal(original.state, 'attached');
  assert.equal(owner.profilePhoto.storageKey, original.file.storageKey);
  const profile = await request('/employees/me', 200, { cookies });
  assert.equal(profile.json.data.profilePhoto, photoUrl);
  assert.ok(!JSON.stringify(profile.json).includes(original.file.storageKey));

  failedUpload = true;
  await uploadAsOwner(502);
  assert.equal(owner.profilePhoto.storageKey, original.file.storageKey);
  assert.equal([...journal.values()][1].state, 'unknown');
  assert.equal(remove.mock.callCount(), 0);
  failedUpload = false;

  await uploadAsOwner(200);
  const replacement = [...journal.values()][2];
  assert.equal(replacement.state, 'attached');
  assert.equal(owner.profilePhoto.storageKey, replacement.file.storageKey);
  assert.equal(original.state, 'deleted');
  assert.equal(remove.mock.callCount(), 1);

  await request(path, 400, { method: 'DELETE', body: { employeeId: 'another-employee' }, cookies });
  failedDelete = true;
  assert.deepEqual((await request(path, 200, { method: 'DELETE', cookies })).json.data, { profilePhoto: null });
  assert.equal(owner.profilePhoto, null);
  assert.equal(replacement.state, 'cleanup');
  assert.equal(replacement.failure, 'delete');
  await request(`/employees/${owner._id}/photo`, 404, { cookies });
  await request(path, 404, { method: 'DELETE', cookies });
});
