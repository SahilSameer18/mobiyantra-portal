import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { PassThrough } from 'node:stream';
import https from 'node:https';

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/hrms_test';
process.env.CLIENT_ORIGIN = 'http://localhost:5173';
process.env.CLOUDINARY_CLOUD_NAME = 'fictional-cloud';
process.env.CLOUDINARY_API_KEY = '123456';
process.env.CLOUDINARY_API_SECRET = 'fictional-secret';
const { FileOperation } = await import('../src/modules/storage/file-operation.model.js');
const { Leave } = await import('../src/modules/leave/leave.model.js');
const { AssetRequest } = await import('../src/modules/assets/asset-request.model.js');
const { Employee } = await import('../src/modules/employees/employee.model.js');
const { getStorageClient } = await import('../src/config/storage.js');
const { startFileUpload, confirmFileAttached, scheduleFileCleanup, processFileCleanup, inspectFileOperations, reconcileFileUpload, abandonFileUpload } = await import('../src/modules/storage/file-operation.service.js');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
const actorId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const requestId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const file = { storageKey: `cld:v1:test:leaveAttachment:${id}`, mimeType: 'image/png', sizeBytes: png.length };
const base = () => ({ _id: id, environment: 'test', module: 'leave', requestId, employeeId: actorId, file: { ...file }, state: 'ready', expectedKeys: [] });
const rejected = status => error => error.statusCode === status;

function fixture(t, initial = base()) {
  const state = { operation: structuredClone(initial), request: { _id: requestId, employeeId: actorId, type: 'paid', status: 'pending', attachment: null, photos: [] }, active: true, inside: false, uploads: 0, deletes: 0, failCreate: false, failReady: false, failRecord: false, failDelete: false, uploadError: false };
  const session = { inTransaction: () => state.inside };
  const query = value => ({ select() { return this; }, session() { return this; }, sort() { return this; }, limit() { return this; }, lean: async () => structuredClone(value) });
  const matches = filter => {
    const op = state.operation;
    return op && filter._id === op._id && (!filter.environment || filter.environment === op.environment)
      && (!filter.state || (filter.state.$in ? filter.state.$in.includes(op.state) : filter.state === op.state))
      && (!filter.leaseId || filter.leaseId === op.leaseId)
      && (!filter.leaseUntil || op.leaseUntil <= filter.leaseUntil.$lte);
  };
  t.mock.method(mongoose.connection, 'transaction', async callback => {
    assert.equal(state.inside, false);
    const snapshot = structuredClone({ operation: state.operation, request: state.request });
    state.inside = true;
    try { return await callback(session); } catch (error) { Object.assign(state, snapshot); throw error; }
    finally { state.inside = false; }
  });
  t.mock.method(Employee, 'findOneAndUpdate', async filter => {
    assert.equal(state.inside, true);
    assert.equal(String(filter._id), actorId);
    return state.active ? { _id: actorId, status: 'active', role: 'employee' } : null;
  });
  for (const Model of [Leave, AssetRequest]) {
    t.mock.method(Model, 'findOne', filter => query(state.request && String(filter.employeeId) === actorId ? state.request : null));
    t.mock.method(Model, 'updateOne', async filter => ({ matchedCount: state.request?.status === filter.status ? 1 : 0 }));
  }
  t.mock.method(FileOperation, 'create', async ([record]) => {
    assert.equal(state.inside, true);
    if (state.failCreate) throw new Error('recorder unavailable');
    state.operation = structuredClone(record);
  });
  t.mock.method(FileOperation, 'findOne', filter => query(matches(filter) ? state.operation : null));
  t.mock.method(FileOperation, 'find', filter => {
    assert.equal(filter.environment, 'test');
    return query(state.operation ? [state.operation] : []);
  });
  t.mock.method(FileOperation, 'updateOne', async (filter, update) => {
    if ((state.failReady && update.$set.state === 'ready') || state.failRecord) throw new Error('recorder unavailable');
    if (!matches(filter)) return { matchedCount: 0 };
    Object.assign(state.operation, update.$set);
    if (update.$inc) state.operation.attempts = (state.operation.attempts ?? 0) + update.$inc.attempts;
    return { matchedCount: 1 };
  });
  const client = getStorageClient();
  t.mock.method(console, 'warn', () => {});
  t.mock.method(client.uploader, 'upload_stream', (options, callback) => {
    assert.equal(state.inside, false);
    assert.equal(state.operation.state, 'uploading');
    assert.equal(options.public_id.split('/').at(-1), state.operation._id);
    state.uploads++;
    const stream = new PassThrough();
    stream.resume();
    stream.on('finish', () => callback(state.uploadError ? new Error('remote failure') : null, { public_id: options.public_id, resource_type: 'image', type: 'authenticated', format: 'png', bytes: png.length, asset_folder: options.asset_folder }));
    return stream;
  });
  t.mock.method(client.uploader, 'destroy', (key, options, callback) => {
    assert.equal(state.inside, false);
    assert.equal(state.operation.state, 'deleting');
    assert.equal(key, `portal/test/${state.operation.module === 'leave' ? 'leaveAttachment' : 'assetRequestPhoto'}/${state.operation._id}`);
    assert.equal(options.type, 'authenticated');
    state.deletes++;
    callback(state.failDelete ? new Error('remote failure') : null, { result: state.alreadyAbsent ? 'not found' : 'ok' });
  });
  return { state, tx: fn => mongoose.connection.transaction(session => fn(session)) };
}

test('durable intent precedes provider access; upload is outside transaction and becomes ready', async t => {
  const { state } = fixture(t);
  const operation = await startFileUpload({ actorId, requestId, module: 'leave', buffer: png });
  assert.equal(state.uploads, 1);
  assert.equal(state.operation.state, 'ready');
  assert.equal(operation.file.storageKey, state.operation.file.storageKey);
  assert.deepEqual(operation.expectedKeys, []);
});

test('missing/foreign/closed/inactive requests and failed journal writes never upload', async t => {
  const { state } = fixture(t);
  const run = () => startFileUpload({ actorId, requestId, module: 'leave', buffer: png });
  state.active = false; await assert.rejects(run(), rejected(403));
  state.active = true; state.request.status = 'approved'; await assert.rejects(run(), rejected(409));
  state.request = null; await assert.rejects(run(), rejected(404));
  state.request = { _id: requestId, status: 'pending' }; state.failCreate = true;
  await assert.rejects(run(), /recorder unavailable/);
  assert.equal(state.uploads, 0);
});

test('uncertain upload and recorder failures retain non-deletable intent', async t => {
  const { state } = fixture(t);
  state.uploadError = true;
  await assert.rejects(startFileUpload({ actorId, requestId, module: 'leave', buffer: png }), rejected(502));
  assert.equal(state.operation.state, 'unknown');
  await assert.rejects(processFileCleanup({ id: state.operation._id }), rejected(409));
  state.failRecord = true;
  await assert.rejects(startFileUpload({ actorId, requestId, module: 'leave', buffer: png }), rejected(502));
  assert.equal(state.operation.state, 'uploading');
  assert.equal(state.deletes, 0);
});

test('confirmed upload with failed ready acknowledgement remains held', async t => {
  const { state } = fixture(t);
  state.failReady = true;
  await assert.rejects(startFileUpload({ actorId, requestId, module: 'leave', buffer: png }), /recorder unavailable/);
  assert.equal(state.operation.state, 'uploading');
  await assert.rejects(processFileCleanup({ id: state.operation._id }), rejected(409));
  assert.equal(state.deletes, 0);
});

test('attachment confirmation requires matching parent metadata, active owner, pending state and same transaction', async t => {
  const { state, tx } = fixture(t);
  const run = session => confirmFileAttached({ id, actorId, session });
  await assert.rejects(run(), rejected(500));
  await assert.rejects(tx(run), rejected(409));
  state.request.attachment = { ...file, sizeBytes: 1 }; await assert.rejects(tx(run), rejected(409));
  state.request.attachment = file; state.request.status = 'cancelled'; await assert.rejects(tx(run), rejected(409));
  state.request.status = 'pending'; state.active = false; await assert.rejects(tx(run), rejected(403));
  state.active = true;
  await assert.rejects(tx(session => confirmFileAttached({ id, actorId: requestId, session })), rejected(404));
  await tx(run); assert.equal(state.operation.state, 'attached');
  await assert.rejects(tx(run), rejected(409));
  assert.equal(state.deletes, 0);
});

test('cleanup is fenced atomically after removal; attached history and current files are retained', async t => {
  const { state, tx } = fixture(t, { ...base(), state: 'attached' });
  const run = session => scheduleFileCleanup({ id, actorId, session });
  await assert.rejects(run(), rejected(500));
  state.request.attachment = file; await assert.rejects(tx(run), rejected(409));
  state.request.attachment = null; state.request.status = 'approved'; await assert.rejects(tx(run), rejected(409));
  state.request.status = 'pending'; await tx(run);
  assert.equal(state.operation.state, 'cleanup');
  state.request.attachment = file;
  await assert.rejects(tx(session => confirmFileAttached({ id, actorId, session })), rejected(409));
  await assert.rejects(processFileCleanup({ id }), rejected(409));
  assert.equal(state.deletes, 0);
});

test('only confirmed unused candidates enter cleanup, even when request has since closed', async t => {
  const { state, tx } = fixture(t);
  state.request.status = 'rejected';
  await tx(session => scheduleFileCleanup({ id, session }));
  assert.deepEqual(await processFileCleanup({ id }), { deleted: true });
  assert.equal(state.operation.state, 'deleted');
  assert.equal(state.operation.attempts, 1);
  await assert.rejects(processFileCleanup({ id }), rejected(409));
  assert.equal(state.deletes, 1);
});

test('failed deletion remains retryable; already absent is successful', async t => {
  const { state } = fixture(t, { ...base(), state: 'cleanup' });
  state.failDelete = true; await assert.rejects(processFileCleanup({ id }), rejected(502));
  assert.equal(state.operation.state, 'cleanup');
  assert.equal(state.operation.failure, 'delete');
  state.failDelete = false; state.alreadyAbsent = true;
  assert.deepEqual(await processFileCleanup({ id }), { deleted: false });
  assert.equal(state.operation.state, 'deleted');
  assert.equal(state.operation.attempts, 2);
});

test('live leases and unknown/ready/attached work are held; expired deletion lease can recover', async t => {
  const { state } = fixture(t);
  for (const status of ['uploading', 'unknown', 'ready', 'attached', 'deleted']) {
    state.operation.state = status; await assert.rejects(processFileCleanup({ id }), rejected(409));
  }
  state.operation.state = 'deleting'; state.operation.leaseId = 'prior'; state.operation.leaseUntil = new Date(Date.now() + 60000);
  await assert.rejects(processFileCleanup({ id }), rejected(409));
  state.operation.leaseUntil = new Date(0);
  await processFileCleanup({ id });
  assert.equal(state.deletes, 1);
});

test('missing parent or wrong environment never permits deletion', async t => {
  const { state } = fixture(t, { ...base(), state: 'cleanup' });
  state.request = null; await assert.rejects(processFileCleanup({ id }), rejected(404));
  state.operation.environment = 'production'; await assert.rejects(processFileCleanup({ id }), rejected(404));
  assert.equal(state.deletes, 0);
});

test('uncertain uploads require a complete private read before becoming confirmed candidates', async t => {
  const { state } = fixture(t, { ...base(), state: 'unknown' });
  let status = 404;
  let body = png;
  let reads = 0;
  t.mock.method(https, 'get', (url, options, callback) => {
    assert.equal(state.inside, false);
    assert.equal(url.searchParams.get('public_id'), `portal/test/leaveAttachment/${id}`);
    reads++;
    const request = new PassThrough();
    const response = new PassThrough();
    response.statusCode = status;
    response.headers = { 'content-type': 'image/png' };
    queueMicrotask(() => { callback(response); queueMicrotask(() => response.end(body)); });
    return request;
  });
  await assert.rejects(reconcileFileUpload({ id }), rejected(404));
  assert.equal(state.operation.state, 'unknown');
  status = 200; body = png.subarray(0, -1);
  await assert.rejects(reconcileFileUpload({ id }), rejected(502));
  assert.equal(state.operation.state, 'unknown');
  body = png; await reconcileFileUpload({ id });
  assert.equal(state.operation.state, 'ready');
  await assert.rejects(reconcileFileUpload({ id }), rejected(409));
  assert.equal(reads, 3);
  await abandonFileUpload({ id });
  assert.equal(state.operation.state, 'cleanup');
  assert.equal(state.deletes, 0);
});

test('manual abandonment refuses attached, uncertain and currently referenced candidates', async t => {
  const { state } = fixture(t);
  state.request.attachment = file;
  await assert.rejects(abandonFileUpload({ id }), rejected(409));
  state.request.attachment = null;
  for (const status of ['attached', 'uploading', 'unknown', 'deleting', 'deleted']) {
    state.operation.state = status;
    await assert.rejects(abandonFileUpload({ id }), rejected(409));
  }
  assert.equal(state.deletes, 0);
});

test('failed cleanup recording leaves its exact deletion lease recoverable', async t => {
  const { state } = fixture(t, { ...base(), state: 'cleanup' });
  const destroy = getStorageClient().uploader.destroy;
  t.mock.method(getStorageClient().uploader, 'destroy', (...args) => {
    state.failRecord = true;
    return destroy(...args);
  });
  await assert.rejects(processFileCleanup({ id }), /recorder unavailable/);
  assert.equal(state.operation.state, 'deleting');
  assert.ok(state.operation.leaseId);
  assert.equal(state.deletes, 1);
  await assert.rejects(processFileCleanup({ id }), rejected(409));
});

test('Asset operations reject new-equipment requests and retain the two-photo snapshot', async t => {
  const { state } = fixture(t);
  state.request.type = 'new';
  await assert.rejects(startFileUpload({ actorId, requestId, module: 'assets', buffer: png }), rejected(409));
  state.request.type = 'repair'; state.request.photos = [{ storageKey: 'first' }, { storageKey: 'second' }];
  const operation = await startFileUpload({ actorId, requestId, module: 'assets', buffer: png });
  assert.deepEqual(operation.expectedKeys, ['first', 'second']);
  assert.match(operation.file.storageKey, /^cld:v1:test:assetRequestPhoto:/);
  assert.equal(state.operation.state, 'ready');
});

test('inspection is read-only and malformed recovery IDs fail before database access', async t => {
  const { state } = fixture(t);
  assert.equal((await inspectFileOperations())[0]._id, id);
  await assert.rejects(inspectFileOperations({ id: '../file' }), rejected(400));
  assert.equal(state.operation.state, 'ready');
  assert.equal(state.uploads + state.deletes, 0);
});

test('legacy records have empty hidden fields; model validates photo count, scope and size', async () => {
  const leave = new Leave({ employeeId: actorId, type: 'paid', startDate: '2026-12-08', endDate: '2026-12-08', days: 1, reason: 'Fictional' });
  assert.equal(leave.attachment, null);
  assert.equal(Leave.schema.path('attachment').options.select, false);
  const asset = new AssetRequest({ employeeId: actorId, type: 'new', categoryId: requestId, description: 'Fictional' });
  assert.deepEqual(asset.photos.toObject(), []);
  assert.equal(AssetRequest.schema.path('photos').options.select, false);
  asset.photos = [file]; await assert.rejects(asset.validate(), /repair\/return/);
  asset.type = 'repair'; asset.assetId = requestId; asset.assignmentId = requestId;
  asset.photos = [file, file, file]; await assert.rejects(asset.validate(), /at most two/);
  asset.photos = [{ ...file, sizeBytes: 2 * 1024 * 1024 + 1 }]; await assert.rejects(asset.validate(), /Invalid request photo/);
  asset.photos = [{ ...file, mimeType: 'application/pdf' }]; await assert.rejects(asset.validate(), /Invalid request photo/);
  asset.photos = [file, file]; await asset.validate();
  assert.notEqual(String(asset.photos[0]._id), String(asset.photos[1]._id));
  const op = new FileOperation(base()); await op.validate();
  const missingId = base(); delete missingId._id;
  await assert.rejects(new FileOperation(missingId).validate(), /_id/);
  op.file.storageKey = 'wrong'; await assert.rejects(op.validate(), /must match/);
});
