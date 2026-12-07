import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { once } from 'node:events';
import { AsyncLocalStorage } from 'node:async_hooks';
import { PassThrough } from 'node:stream';
import https from 'node:https';
import mongoose from 'mongoose';
import { PDFDocument } from 'pdf-lib';

// Real middleware/JWT/multipart and parsers; fictional, simulated DB/provider.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/hrms_test';
process.env.CLIENT_ORIGIN = 'http://localhost:5173';
process.env.JWT_SECRET = 'a'.repeat(64);
process.env.CLOUDINARY_CLOUD_NAME = 'fictional-cloud';
process.env.CLOUDINARY_API_KEY = '123456';
process.env.CLOUDINARY_API_SECRET = 'fictional-secret';
const { default: app } = await import('../src/app.js');
const { Employee } = await import('../src/modules/employees/employee.model.js');
const { Leave } = await import('../src/modules/leave/leave.model.js');
const { FileOperation } = await import('../src/modules/storage/file-operation.model.js');
const { AuthSession } = await import('../src/modules/auth/auth.model.js');
const { issueSessionTokens } = await import('../src/modules/auth/auth.session.js');
const { getStorageClient } = await import('../src/config/storage.js');
const { putLeaveAttachment, removeLeaveAttachment, readLeaveAttachment, checkLeaveAttachmentAccess } = await import('../src/modules/leave/leave-attachment.service.js');
const { getLeaveRequest, getMyLeaveRequests, getAdminLeaveRequests, cancelMyLeaveRequest, decideLeaveRequest } = await import('../src/modules/leave/leave.service.js');
const { processFileCleanup } = await import('../src/modules/storage/file-operation.service.js');
const owner = '100000000000000000000001';
const foreign = '100000000000000000000002';
const admin = '100000000000000000000003';
const requestId = '500000000000000000000001';
const oldId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const oldFile = { storageKey: `cld:v1:test:leaveAttachment:${oldId}`, mimeType: 'image/png', sizeBytes: 68, uploadedAt: new Date('2026-12-07T00:00:00Z') };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
let pdf;
before(async () => { const doc = await PDFDocument.create(); doc.addPage([100, 100]); pdf = Buffer.from(await doc.save()); });
const status = code => error => error.statusCode === code;
const path = `/api/leave/requests/${requestId}/attachment`;

function setup(t, { attachment = null } = {}) {
  const context = new AsyncLocalStorage();
  const session = { inTransaction: () => context.getStore() === true };
  const state = {
    request: { _id: requestId, employeeId: owner, type: 'permission', reason: 'Fictional leave', days: 1,
      startDate: '2026-12-08', endDate: '2026-12-08', status: 'pending', attachment, __v: 0 },
    accounts: new Map([owner, foreign, admin].map(id => [id, { _id: id, fullName: 'Example', email: 'example@test.invalid', role: id === admin ? 'admin' : 'employee', status: 'active', passwordVersion: 0 }])),
    operations: new Map(), uploads: [], deletes: [], reads: [], held: [], objects: new Map(),
  };
  if (attachment) {
    state.operations.set(oldId, { _id: oldId, environment: 'test', module: 'leave', requestId, employeeId: owner,
      file: { storageKey: attachment.storageKey, mimeType: attachment.mimeType, sizeBytes: attachment.sizeBytes }, state: 'attached' });
    state.objects.set(`portal/test/leaveAttachment/${oldId}`, png);
  }
  const get = (row, key) => key.split('.').reduce((value, part) => value?.[part], row) ?? null;
  const matches = (row, filter) => row && Object.entries(filter).every(([key, expected]) => {
    const actual = get(row, key);
    if (expected && typeof expected === 'object') {
      if ('$in' in expected) return expected.$in.includes(actual);
      if ('$lte' in expected) return actual <= expected.$lte;
    }
    return String(actual) === String(expected);
  });
  const query = fn => {
    const q = { select() { return q; }, session(value) { assert.equal(value, session); return q; }, lean() { return q; },
      then(resolve, reject) { return Promise.resolve().then(fn).then(resolve, reject); } };
    return q;
  };
  let tail = Promise.resolve();
  t.mock.method(mongoose.connection, 'transaction', callback => {
    const task = tail.then(async () => {
      const run = async () => {
        const snapshot = structuredClone({ request: state.request, operations: state.operations });
        try {
          const result = await context.run(true, () => callback(session));
          if (state.retryCommit && snapshot.request.attachment?.storageKey !== state.request.attachment?.storageKey) {
            state.retryCommit = false;
            Object.assign(state, snapshot);
            return run();
          }
          return { result, referenceChanged: snapshot.request.attachment?.storageKey !== state.request.attachment?.storageKey };
        } catch (error) { Object.assign(state, snapshot); throw error; }
      };
      const saved = await run();
      if (state.unknownCommit && saved.referenceChanged) { state.unknownCommit = false; throw new Error('Unknown commit acknowledgement'); }
      return saved.result;
    });
    tail = task.catch(() => {});
    return task;
  });
  t.mock.method(Employee, 'findById', id => query(() => structuredClone(state.accounts.get(String(id)) ?? null)));
  t.mock.method(Employee, 'findOneAndUpdate', (filter, update, options) => {
    assert.equal(options.session, session);
    assert.deepEqual(update, { $inc: { __v: 1 } });
    return query(() => {
      const account = state.accounts.get(String(filter._id));
      return matches(account, filter) ? structuredClone(account) : null;
    });
  });
  t.mock.method(Leave, 'findOne', filter => query(() => {
    const value = matches(state.request, filter) ? structuredClone(state.request) : null;
    if (!session.inTransaction()) state.afterAccessRead?.();
    return value;
  }));
  t.mock.method(Leave, 'exists', () => query(() => null));
  t.mock.method(Leave, 'findById', id => query(() => String(state.request?._id) === String(id) ? structuredClone(state.request) : null));
  t.mock.method(Leave, 'findOneAndUpdate', (filter, update, options) => query(() => {
    assert.equal(options.session, session);
    assert.equal(options.runValidators, true);
    assert.equal(options.returnDocument, 'after');
    if (state.failReference && Object.hasOwn(update.$set, 'attachment')) throw new Error('Reference write failed');
    if (!matches(state.request, filter)) return null;
    Object.assign(state.request, update.$set, { updatedAt: new Date() });
    return structuredClone(state.request);
  }));
  t.mock.method(Leave, 'updateOne', async (filter, update, options) => {
    assert.equal(options.session, session);
    return { matchedCount: matches(state.request, filter) ? 1 : 0 };
  });
  t.mock.method(FileOperation, 'create', async ([record], options) => {
    assert.equal(options.session, session);
    if (state.failIntent) throw new Error('Journal intent failed');
    state.operations.set(record._id, structuredClone(record));
  });
  t.mock.method(FileOperation, 'findOne', filter => query(() => structuredClone([...state.operations.values()].find(row => matches(row, filter)) ?? null)));
  t.mock.method(FileOperation, 'updateOne', async (filter, update) => {
    const record = [...state.operations.values()].find(row => matches(row, filter));
    if (!record) return { matchedCount: 0 };
    if (state.failAttach && update.$set.state === 'attached') throw new Error('Journal attach failed');
    if (state.failCleanupQueue && update.$set.state === 'cleanup' && record._id === oldId) throw new Error('Journal cleanup failed');
    Object.assign(record, update.$set);
    if (update.$inc) record.attempts = (record.attempts ?? 0) + update.$inc.attempts;
    return { matchedCount: 1 };
  });
  const client = getStorageClient();
  t.mock.method(console, 'warn', () => {});
  t.mock.method(client.uploader, 'upload_stream', (options, callback) => {
    assert.equal(context.getStore(), undefined, 'Provider upload must be outside transaction callbacks');
    const operation = [...state.operations.values()].find(op => options.public_id.includes(op._id));
    assert.equal(operation.state, 'uploading', 'Intent must precede upload');
    const stream = new PassThrough(); const chunks = [];
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('finish', () => {
      const bytes = Buffer.concat(chunks);
      const call = { options, callback, bytes, finish() {
        if (state.uploadError) return callback(new Error('Provider unavailable'));
        state.objects.set(options.public_id, bytes);
        state.afterUpload?.(operation);
        callback(null, { public_id: options.public_id, resource_type: options.resource_type,
          type: 'authenticated', format: bytes[0] === 137 ? 'png' : undefined,
          bytes: bytes.length, asset_folder: options.asset_folder });
      } };
      state.uploads.push(call);
      if (state.holdUploads) { state.held.push(call); state.onHeld?.(); } else call.finish();
    });
    return stream;
  });
  t.mock.method(client.uploader, 'destroy', (key, options, callback) => {
    assert.equal(context.getStore(), undefined, 'Provider deletion must be outside transaction callbacks');
    assert.notEqual(state.request?.attachment?.storageKey.split(':').at(-1), key.split('/').at(-1));
    state.deletes.push(key);
    if (state.deleteError) return callback(new Error('Provider unavailable'));
    const existed = state.objects.delete(key);
    callback(null, { result: existed ? 'ok' : 'not found' });
  });
  t.mock.method(https, 'get', (url, options, callback) => {
    const key = url.searchParams.get('public_id'); state.reads.push(key);
    const request = new PassThrough(); const response = new PassThrough();
    response.statusCode = state.readStatus ?? (state.objects.has(key) ? 200 : 404);
    response.headers = { 'content-type': key.endsWith('.pdf') ? 'application/pdf' : 'image/png', location: 'https://private.invalid', 'set-cookie': 'private' };
    queueMicrotask(() => { callback(response); if (!state.holdRead) queueMicrotask(() => response.end(state.readBody ?? state.objects.get(key))); });
    state.lastRead = { request, response };
    return request;
  });
  const authSessions = new Map([...state.accounts.keys()].map((id, index) => [id, { _id: `70000000000000000000000${index + 1}`, employeeId: id, passwordVersion: 0, expiresAt: new Date(Date.now() + 60000) }]));
  t.mock.method(AuthSession, 'findOne', filter => query(() => authSessions.get(String(filter.employeeId))));
  state.cookie = id => `hrms_session=${issueSessionTokens(authSessions.get(id), 0).accessToken}`;
  return state;
}

async function serverFor(t) {
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}
const put = () => ({ actorId: owner, requestId, buffer: png });
function form(buffer = png, mimeType = 'image/png', name = 'fictional.png') {
  const body = new FormData(); body.append('file', new Blob([buffer], { type: mimeType }), name); return body;
}

test('upload then replacement atomically attaches confirmed metadata and cleans only the old file', async t => {
  const state = setup(t);
  const first = await putLeaveAttachment(put());
  assert.equal(first.attachment.url, path);
  assert.deepEqual(Object.keys(first.attachment).sort(), ['mimeType', 'sizeBytes', 'uploadedAt', 'url']);
  const firstKey = state.request.attachment.storageKey;
  assert.equal([...state.operations.values()][0].state, 'attached');
  await putLeaveAttachment(put());
  assert.notEqual(state.request.attachment.storageKey, firstKey);
  assert.equal(state.deletes.length, 1);
  assert.equal(state.operations.get(firstKey.split(':').at(-1)).state, 'deleted');
  assert.equal(state.request.days, 1);
  assert.equal(state.request.status, 'pending');
});

test('removal clears the reference and journal together; repeated removal is 404', async t => {
  const state = setup(t, { attachment: oldFile });
  assert.deepEqual(await removeLeaveAttachment({ actorId: owner, requestId }), { attachment: null });
  assert.equal(state.request.attachment, null);
  assert.equal(state.operations.get(oldId).state, 'deleted');
  await assert.rejects(removeLeaveAttachment({ actorId: owner, requestId }), status(404));
  assert.equal(state.deletes.length, 1);
});

test('invalid, foreign, missing, inactive and Admin writes never reach provider or journal', async t => {
  const state = setup(t);
  await assert.rejects(putLeaveAttachment({ ...put(), requestId: 'invalid' }), status(400));
  await assert.rejects(putLeaveAttachment({ ...put(), actorId: foreign }), status(404));
  await assert.rejects(putLeaveAttachment({ ...put(), actorId: admin }), status(403));
  state.accounts.get(owner).status = 'disabled'; await assert.rejects(putLeaveAttachment(put()), status(403));
  state.accounts.get(owner).status = 'active'; state.request = null;
  await assert.rejects(putLeaveAttachment(put()), status(404));
  assert.equal(state.uploads.length, 0); assert.equal(state.operations.size, 0);
});

test('closed history retains attachment and denies changes, including closed requests without files', async t => {
  const state = setup(t, { attachment: oldFile });
  for (const closed of ['approved', 'rejected', 'cancelled']) {
    state.request.status = closed;
    for (const actorId of [owner, admin]) {
      const file = await readLeaveAttachment({ actorId, requestId });
      const chunks = []; for await (const chunk of file.stream) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), png);
    }
    await assert.rejects(putLeaveAttachment(put()), status(409));
    await assert.rejects(removeLeaveAttachment({ actorId: owner, requestId }), status(409));
  }
  state.request.attachment = null;
  await assert.rejects(removeLeaveAttachment({ actorId: owner, requestId }), status(409));
  assert.equal(state.deletes.length, 0);
});

test('unauthorized reads and absent attachments do not contact provider', async t => {
  const state = setup(t);
  await assert.rejects(readLeaveAttachment({ actorId: foreign, requestId }), status(404));
  await assert.rejects(readLeaveAttachment({ actorId: owner, requestId }), status(404));
  state.accounts.get(admin).status = 'disabled';
  await assert.rejects(readLeaveAttachment({ actorId: admin, requestId }), status(403));
  assert.equal(state.reads.length, 0);
});

test('provider/journal failures preserve old reference and unresolved upload intent', async t => {
  const state = setup(t, { attachment: oldFile });
  state.failIntent = true; await assert.rejects(putLeaveAttachment(put()), /Journal intent failed/);
  assert.equal(state.uploads.length, 0);
  state.failIntent = false; state.uploadError = true;
  await assert.rejects(putLeaveAttachment(put()), status(502));
  assert.equal(state.request.attachment.storageKey, oldFile.storageKey);
  assert.equal([...state.operations.values()].at(-1).state, 'unknown');
  assert.equal(state.deletes.length, 0);
});

test('failed reference write/attach record/old cleanup queue rolls back replacement', async t => {
  const state = setup(t, { attachment: oldFile });
  for (const flag of ['failReference', 'failAttach', 'failCleanupQueue']) {
    state[flag] = true;
    await assert.rejects(putLeaveAttachment(put()));
    state[flag] = false;
    assert.equal(state.request.attachment.storageKey, oldFile.storageKey);
    assert.equal(state.operations.get(oldId).state, 'attached');
    assert.equal([...state.operations.values()].at(-1).state, 'cleanup');
    assert.equal(state.deletes.length, 0);
  }
});

test('failed cleanup queue rolls back removal; cleanup outage after commit preserves success', async t => {
  const state = setup(t, { attachment: oldFile });
  state.failCleanupQueue = true;
  await assert.rejects(removeLeaveAttachment({ actorId: owner, requestId }), /Journal cleanup failed/);
  assert.equal(state.request.attachment.storageKey, oldFile.storageKey);
  state.failCleanupQueue = false; state.deleteError = true;
  assert.deepEqual(await removeLeaveAttachment({ actorId: owner, requestId }), { attachment: null });
  assert.equal(state.operations.get(oldId).state, 'cleanup');
  state.deleteError = false; await processFileCleanup({ id: oldId });
  assert.equal(state.operations.get(oldId).state, 'deleted');
});

test('successful replacement remains successful when old provider cleanup fails', async t => {
  const state = setup(t, { attachment: oldFile }); state.deleteError = true;
  const saved = await putLeaveAttachment(put());
  assert.equal(saved.attachment.mimeType, 'image/png');
  assert.notEqual(state.request.attachment.storageKey, oldFile.storageKey);
  assert.equal(state.operations.get(oldId).state, 'cleanup');
});

test('unknown commit acknowledgement keeps the committed candidate and durable old cleanup', async t => {
  const state = setup(t, { attachment: oldFile }); state.unknownCommit = true;
  await assert.rejects(putLeaveAttachment(put()), /Unknown commit/);
  assert.notEqual(state.request.attachment.storageKey, oldFile.storageKey);
  assert.equal([...state.operations.values()].at(-1).state, 'attached');
  assert.equal(state.operations.get(oldId).state, 'cleanup');
  assert.equal(state.deletes.length, 0);
});

test('transaction retry uses one provider upload and the same candidate', async t => {
  const state = setup(t, { attachment: oldFile }); state.retryCommit = true;
  await putLeaveAttachment(put());
  assert.equal(state.uploads.length, 1);
  assert.equal(state.deletes.length, 1);
  assert.equal([...state.operations.values()].at(-1).state, 'attached');
});

test('approval/cancellation or account disabling during upload prevents late attachment commit', async t => {
  const state = setup(t, { attachment: oldFile });
  for (const change of ['approved', 'rejected', 'cancelled', 'disabled']) {
    state.request.status = 'pending'; state.accounts.get(owner).status = 'active';
    state.afterUpload = () => { if (change === 'disabled') state.accounts.get(owner).status = change; else state.request.status = change; };
    await assert.rejects(putLeaveAttachment(put()), status(change === 'disabled' ? 403 : 409));
    assert.equal(state.request.attachment.storageKey, oldFile.storageKey);
    assert.equal([...state.operations.values()].at(-1).state, 'cleanup');
  }
  assert.equal(state.deletes.length, 0);
});

test('two staged replacements allow only one matching reference to win', async t => {
  const state = setup(t, { attachment: oldFile }); state.holdUploads = true;
  const held = new Promise(resolve => { state.onHeld = () => { if (state.held.length === 2) resolve(); }; });
  const first = putLeaveAttachment(put());
  const second = putLeaveAttachment(put());
  const completed = Promise.allSettled([first, second]);
  const firstCompleted = Promise.race([first, second]);
  await held;
  state.held[0].finish(); await firstCompleted;
  const winner = state.request.attachment.storageKey;
  state.held[1].finish();
  const results = await completed;
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.statusCode, 409);
  assert.equal(state.request.attachment.storageKey, winner);
  assert.equal(state.deletes.length, 1);
  assert.equal([...state.operations.values()].filter(op => op.state === 'attached').length, 1);
  assert.equal([...state.operations.values()].filter(op => op.state === 'cleanup').length, 1);
});

test('untracked old reference blocks removal/replacement rather than deleting an unproven object', async t => {
  const state = setup(t, { attachment: oldFile }); state.operations.clear();
  await assert.rejects(removeLeaveAttachment({ actorId: owner, requestId }), status(409));
  await assert.rejects(putLeaveAttachment(put()), status(409));
  assert.equal(state.request.attachment.storageKey, oldFile.storageKey);
  assert.equal(state.deletes.length, 0);
});

test('a stale removal cannot clear a newer attachment', async t => {
  const state = setup(t, { attachment: oldFile });
  const fresh = { ...oldFile, storageKey: oldFile.storageKey.replace(oldId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb') };
  state.afterAccessRead = () => { state.request.attachment = fresh; };
  await assert.rejects(removeLeaveAttachment({ actorId: owner, requestId }), status(409));
  assert.equal(state.request.attachment.storageKey, fresh.storageKey);
  assert.equal(state.operations.get(oldId).state, 'attached');
  assert.equal(state.deletes.length, 0);
});

test('existing cancellation and Admin approval/rejection retain the stored evidence', async t => {
  const state = setup(t, { attachment: oldFile });
  await cancelMyLeaveRequest({ employeeId: owner, requestId });
  assert.equal(state.request.status, 'cancelled');
  assert.equal(state.request.attachment.storageKey, oldFile.storageKey);
  for (const decision of ['approved', 'rejected']) {
    state.request.status = 'pending';
    await decideLeaveRequest({ actorId: admin, requestId, input: { decision } });
    assert.equal(state.request.status, decision);
    assert.equal(state.request.attachment.storageKey, oldFile.storageKey);
  }
  assert.equal(state.operations.get(oldId).state, 'attached');
  assert.equal(state.deletes.length, 0);
});

test('owner/Admin detail and list expose only safe attachment metadata; legacy is null', async t => {
  const state = setup(t, { attachment: oldFile });
  for (const actorId of [owner, admin]) {
    const record = await getLeaveRequest({ actorId, requestId });
    assert.equal(record.attachment.url, path);
    assert.equal(JSON.stringify(record).includes('storageKey'), false);
  }
  t.mock.method(Leave, 'aggregate', async pipeline => {
    const projection = pipeline[2].$facet.items.at(-1).$project;
    assert.deepEqual(projection.attachment.$cond[1], {
      mimeType: '$attachment.mimeType', sizeBytes: '$attachment.sizeBytes', uploadedAt: '$attachment.uploadedAt',
    });
    return [{ items: [state.request], statusCounts: [{ _id: 'pending', count: 1 }] }];
  });
  for (const result of [await getMyLeaveRequests({ employeeId: owner }), await getAdminLeaveRequests({ actorId: admin })]) {
    assert.equal(result.items[0].attachment.url, path);
    assert.equal(JSON.stringify(result.items[0].attachment).includes('storageKey'), false);
  }
  delete state.request.attachment;
  assert.equal((await getLeaveRequest({ actorId: owner, requestId })).attachment, null);
});

test('all three attachment endpoints enforce real cookies, roles, Origin and access before multipart', async t => {
  const state = setup(t); const base = await serverFor(t);
  for (const method of ['PUT', 'GET', 'DELETE']) {
    const response = await fetch(base + path, { method }); assert.equal(response.status, 401); await response.arrayBuffer();
  }
  for (const [cookie, method, suffix, headers, expected] of [
    [state.cookie(owner), 'PUT', '', { Origin: 'https://foreign.invalid' }, 403],
    [state.cookie(admin), 'PUT', '', {}, 403],
    [state.cookie(foreign), 'PUT', '', {}, 404],
    [state.cookie(owner), 'PUT', '?storageKey=forged', {}, 400],
    [state.cookie(owner), 'PUT', '', {}, 400],
  ]) {
    const response = await fetch(base + path + suffix, { method, headers: { Cookie: cookie, ...headers } });
    assert.equal(response.status, expected); await response.arrayBuffer();
  }
  state.request.status = 'approved';
  const closed = await fetch(base + path, { method: 'PUT', headers: { Cookie: state.cookie(owner) } });
  assert.equal(closed.status, 409); await closed.arrayBuffer();
  assert.equal(state.uploads.length, 0);
});

test('real cookie multipart upload/read/remove responds with safe metadata and private headers', async t => {
  const state = setup(t); const base = await serverFor(t);
  const response = await fetch(base + path, { method: 'PUT', headers: { Cookie: state.cookie(owner) }, body: form() });
  assert.equal(response.status, 200); const json = await response.json();
  assert.equal(json.data.attachment.url, path);
  assert.equal(JSON.stringify(json).includes('storageKey'), false);
  for (const account of [owner, admin]) {
    const file = await fetch(base + path, { headers: { Cookie: state.cookie(account) } });
    assert.equal(file.status, 200); assert.equal(file.headers.get('cache-control'), 'no-store');
    assert.equal(file.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(file.headers.get('content-type'), 'image/png');
    assert.equal(file.headers.get('content-disposition'), 'inline; filename="leave-attachment.png"');
    assert.equal(file.headers.get('set-cookie'), null); assert.equal(file.headers.get('location'), null);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
  }
  const removed = await fetch(base + path, { method: 'DELETE', headers: { Cookie: state.cookie(owner) } });
  assert.equal(removed.status, 200); assert.deepEqual((await removed.json()).data, { attachment: null });
});

test('PDF is stored as authenticated raw and downloaded as an attachment', async t => {
  const state = setup(t); const base = await serverFor(t);
  const response = await fetch(base + path, { method: 'PUT', headers: { Cookie: state.cookie(owner) }, body: form(pdf, 'application/pdf', 'fictional.pdf') });
  assert.equal(response.status, 200); await response.arrayBuffer();
  assert.equal(state.uploads[0].options.resource_type, 'raw');
  assert.ok(state.uploads[0].options.public_id.endsWith('.pdf'));
  const file = await fetch(base + path, { headers: { Cookie: state.cookie(admin) } });
  assert.equal(file.status, 200); assert.equal(file.headers.get('content-disposition'), 'attachment; filename="leave-attachment.pdf"');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), pdf);
});

test('invalid multipart/content/body fields are rejected without provider calls', async t => {
  const state = setup(t); const base = await serverFor(t);
  const extra = form(); extra.append('storageKey', 'forged');
  const double = form(); double.append('file', new Blob([png], { type: 'image/png' }), 'extra.png');
  for (const body of [form(Buffer.from('invalid')), form(png, 'application/pdf', 'fake.pdf'), form(Buffer.alloc(5 * 1024 * 1024 + 1)), extra, double]) {
    const response = await fetch(base + path, { method: 'PUT', headers: { Cookie: state.cookie(owner) }, body });
    assert.ok([400, 413].includes(response.status)); await response.arrayBuffer();
  }
  const removed = await fetch(base + path, { method: 'DELETE', headers: { Cookie: state.cookie(owner), 'Content-Type': 'application/json' }, body: JSON.stringify({ actorId: foreign }) });
  assert.equal(removed.status, 400); await removed.arrayBuffer();
  const textBody = await fetch(base + path, { method: 'DELETE', headers: { Cookie: state.cookie(owner), 'Content-Type': 'text/plain' }, body: 'actorId=forged' });
  assert.equal(textBody.status, 400); await textBody.arrayBuffer();
  assert.equal(state.uploads.length + state.deletes.length, 0);
});

test('missing provider content and pre-byte stream failures keep safe JSON errors', async t => {
  const state = setup(t, { attachment: oldFile }); const base = await serverFor(t);
  state.readStatus = 404;
  const missing = await fetch(base + path, { headers: { Cookie: state.cookie(owner) } });
  assert.equal(missing.status, 404); await missing.arrayBuffer();
  state.readStatus = 200; state.readBody = Buffer.alloc(0);
  const empty = await fetch(base + path, { headers: { Cookie: state.cookie(owner) } });
  assert.equal(empty.status, 502); assert.equal((await empty.json()).success, false);
  assert.equal(empty.headers.get('content-disposition'), null);
});

test('client disconnect aborts the private reader and closes its upstream resources', async t => {
  const state = setup(t, { attachment: oldFile }); const base = await serverFor(t);
  state.holdRead = true;
  const abort = new AbortController();
  const opening = fetch(base + path, { headers: { Cookie: state.cookie(owner) }, signal: abort.signal });
  const rejected = assert.rejects(opening, error => error.name === 'AbortError');
  // Wait for the simulated upstream headers without polling the network.
  const originalGet = https.get;
  // The route has not reached its async provider call until the next event turn.
  const opened = new Promise(resolve => t.mock.method(https, 'get', (...args) => {
    const request = originalGet(...args); resolve(); return request;
  }));
  await opened;
  const closed = once(state.lastRead.request, 'close');
  abort.abort(); await rejected; await closed;
  assert.equal(state.lastRead.response.destroyed, true);
});

test('mid-transfer upstream failure closes the download instead of appending JSON', async t => {
  const state = setup(t, { attachment: oldFile }); const base = await serverFor(t);
  t.mock.method(https, 'get', (url, options, callback) => {
    const request = new PassThrough(); const response = new PassThrough();
    response.statusCode = 200; response.headers = { 'content-type': 'image/png' };
    queueMicrotask(() => {
      callback(response); response.write(png.subarray(0, 10));
      setTimeout(() => response.destroy(new Error('Fictional provider body failure')), 30);
    });
    return request;
  });
  const response = await fetch(base + path, { headers: { Cookie: state.cookie(owner) } });
  assert.equal(response.status, 200);
  await assert.rejects(response.arrayBuffer());
});
