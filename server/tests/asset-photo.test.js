import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { AsyncLocalStorage } from 'node:async_hooks';
import { PassThrough } from 'node:stream';
import https from 'node:https';
import mongoose from 'mongoose';

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/hrms_test';
process.env.CLIENT_ORIGIN = 'http://localhost:5173';
process.env.JWT_SECRET = 'a'.repeat(64);
process.env.CLOUDINARY_CLOUD_NAME = 'fictional-cloud';
process.env.CLOUDINARY_API_KEY = '123456';
process.env.CLOUDINARY_API_SECRET = 'fictional-secret';
const { default: app } = await import('../src/app.js');
const { Employee } = await import('../src/modules/employees/employee.model.js');
const { AssetRequest } = await import('../src/modules/assets/asset-request.model.js');
const { FileOperation } = await import('../src/modules/storage/file-operation.model.js');
const { AuthSession } = await import('../src/modules/auth/auth.model.js');
const { issueSessionTokens } = await import('../src/modules/auth/auth.session.js');
const { getStorageClient } = await import('../src/config/storage.js');
const { saveAssetPhoto, removeAssetPhoto, readAssetPhoto, checkAssetPhotoAccess } = await import('../src/modules/assets/asset-photo.service.js');
const { processFileCleanup } = await import('../src/modules/storage/file-operation.service.js');
const owner = '100000000000000000000001', other = '100000000000000000000002', admin = '100000000000000000000003';
const requestId = '500000000000000000000001', photoId = '600000000000000000000001';
const oldId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
const oldPhoto = { _id: photoId, storageKey: `cld:v1:test:assetRequestPhoto:${oldId}`, mimeType: 'image/png', sizeBytes: png.length, uploadedAt: '2026-12-07T00:00:00Z' };
const copy = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const status = code => error => error.statusCode === code;
const basePath = `/api/assets/requests/${requestId}/photos`;
const input = () => ({ actorId: owner, requestId, buffer: png });

// Real HTTP/JWT/multipart/parsers; models/provider are simulated. Transaction
// serialization/retries below are fixtures, not proof of MongoDB concurrency.
function setup(t, photos = []) {
  const context = new AsyncLocalStorage();
  const session = { inTransaction: () => context.getStore() === true };
  const state = { request: { _id: requestId, employeeId: owner, type: 'repair', status: 'pending', photos: copy(photos),
    assetId: '700000000000000000000001', assignmentId: '800000000000000000000001' }, operations: new Map(), objects: new Map(), uploads: [], deletes: [], reads: [], held: [],
    accounts: new Map([owner, other, admin].map(id => [id, { _id: id, fullName: 'Fictional', email: 'fictional@example.test', status: 'active', role: id === admin ? 'admin' : 'employee', passwordVersion: 0 }])) };
  for (const photo of photos) {
    const id = photo.storageKey.split(':').at(-1);
    state.operations.set(id, { _id: id, environment: 'test', module: 'assets', requestId, employeeId: owner, file: { storageKey: photo.storageKey, mimeType: photo.mimeType, sizeBytes: photo.sizeBytes }, state: 'attached' });
    state.objects.set(`portal/test/assetRequestPhoto/${id}`, png);
  }
  const matches = (row, filter) => row && Object.entries(filter).every(([key, expected]) => {
    if (key === '$expr') { assert.deepEqual(expected, { $lt: [{ $size: { $ifNull: ['$photos', []] } }, 2] }); return (row.photos ?? []).length < 2; }
    const actual = key.split('.').reduce((value, part) => value?.[part], row) ?? null;
    if (expected && typeof expected === 'object') {
      if ('$in' in expected) return expected.$in.includes(actual);
      if ('$elemMatch' in expected) return (actual ?? []).some(value => matches(value, expected.$elemMatch));
    }
    return String(actual) === String(expected);
  });
  const query = fn => { const q = { select() { return q; }, session(value) { assert.equal(value, session); return q; }, lean() { return q; }, then(resolve, reject) { return Promise.resolve().then(fn).then(resolve, reject); } }; return q; };
  let tail = Promise.resolve();
  t.mock.method(mongoose.connection, 'transaction', callback => {
    const task = tail.then(async () => {
      const run = async () => {
        const request = copy(state.request); const operations = new Map([...state.operations].map(([id, op]) => [id, copy(op)]));
        try {
          const result = await context.run(true, () => callback(session));
          const changed = JSON.stringify(request?.photos) !== JSON.stringify(state.request?.photos);
          if (changed && state.retryCommit) { state.retryCommit = false; state.request = request; state.operations = operations; return run(); }
          return { result, changed };
        } catch (error) { state.request = request; state.operations = operations; throw error; }
      };
      const saved = await run();
      if (saved.changed && state.unknownCommit) { state.unknownCommit = false; throw new Error('Unknown commit acknowledgement'); }
      return saved.result;
    }); tail = task.catch(() => {}); return task;
  });
  t.mock.method(Employee, 'findById', id => query(() => copy(state.accounts.get(String(id)) ?? null)));
  t.mock.method(Employee, 'findOneAndUpdate', (filter, update, options) => query(() => {
    assert.equal(options.session, session); assert.deepEqual(update, { $inc: { __v: 1 } });
    const actor = state.accounts.get(String(filter._id)); return matches(actor, filter) ? copy(actor) : null;
  }));
  t.mock.method(AssetRequest, 'findOne', filter => query(() => {
    const record = matches(state.request, filter) ? copy(state.request) : null;
    if (!session.inTransaction()) state.afterAccessRead?.();
    return record;
  }));
  t.mock.method(AssetRequest, 'findOneAndUpdate', (filter, update, options) => query(() => {
    assert.equal(options.session, session); assert.equal(options.runValidators, true);
    if (state.failReference) throw new Error('Reference failed');
    if (!matches(state.request, filter)) return null;
    if (update.$push) state.request.photos = [...(state.request.photos ?? []), copy(update.$push.photos)];
    if (update.$set?.['photos.$']) { const index = state.request.photos.findIndex(photo => matches(photo, filter.photos.$elemMatch)); state.request.photos[index] = copy(update.$set['photos.$']); }
    if (update.$pull) state.request.photos = state.request.photos.filter(photo => !matches(photo, update.$pull.photos));
    return copy(state.request);
  }));
  t.mock.method(AssetRequest, 'updateOne', async (filter, update, options) => { assert.equal(options.session, session); return { matchedCount: matches(state.request, filter) ? 1 : 0 }; });
  t.mock.method(FileOperation, 'create', async ([record]) => { if (state.failIntent) throw new Error('Intent failed'); state.operations.set(record._id, copy(record)); });
  t.mock.method(FileOperation, 'findOne', filter => query(() => copy([...state.operations.values()].find(record => matches(record, filter)) ?? null)));
  t.mock.method(FileOperation, 'updateOne', async (filter, update) => {
    const record = [...state.operations.values()].find(record => matches(record, filter)); if (!record) return { matchedCount: 0 };
    if (state.failAttach && update.$set.state === 'attached') throw new Error('Attach failed');
    if (state.failCleanup && record._id === oldId && update.$set.state === 'cleanup') throw new Error('Cleanup journal failed');
    Object.assign(record, copy(update.$set)); return { matchedCount: 1 };
  });
  t.mock.method(console, 'warn', () => {});
  const client = getStorageClient();
  t.mock.method(client.uploader, 'upload_stream', (options, callback) => {
    assert.equal(context.getStore(), undefined);
    assert.equal([...state.operations.values()].find(op => options.public_id.endsWith(op._id)).state, 'uploading');
    const stream = new PassThrough(); const chunks = []; stream.on('data', chunk => chunks.push(chunk));
    stream.on('finish', () => {
      const bytes = Buffer.concat(chunks); const call = { options, finish() {
        if (state.uploadError) return callback(new Error('Provider unavailable'));
        state.objects.set(options.public_id, bytes); state.afterUpload?.();
        callback(null, { public_id: options.public_id, resource_type: 'image', type: 'authenticated', bytes: bytes.length, format: 'png', asset_folder: options.asset_folder });
      } }; state.uploads.push(call);
      if (state.holdUploads) { state.held.push(call); state.onHeld?.(); } else call.finish();
    }); return stream;
  });
  t.mock.method(client.uploader, 'destroy', (key, options, callback) => {
    assert.equal(context.getStore(), undefined);
    assert.ok(!(state.request.photos ?? []).some(photo => key.endsWith(photo.storageKey.split(':').at(-1))));
    state.deletes.push(key);
    if (state.deleteError) return callback(new Error('Provider unavailable'));
    callback(null, { result: state.objects.delete(key) ? 'ok' : 'not found' });
  });
  t.mock.method(https, 'get', (url, options, callback) => {
    const key = url.searchParams.get('public_id'); state.reads.push(key);
    const request = new PassThrough(); const response = new PassThrough();
    response.statusCode = state.objects.has(key) ? 200 : 404; response.headers = { 'content-type': 'image/png', 'set-cookie': 'private', location: 'https://private.invalid' };
    queueMicrotask(() => { callback(response); queueMicrotask(() => response.end(state.objects.get(key))); }); return request;
  });
  const sessions = new Map([...state.accounts.keys()].map((id, i) => [id, { _id: `90000000000000000000000${i}`, employeeId: id, passwordVersion: 0, expiresAt: new Date(Date.now() + 60000) }]));
  t.mock.method(AuthSession, 'findOne', filter => query(() => sessions.get(String(filter.employeeId))));
  state.cookie = id => `hrms_session=${issueSessionTokens(sessions.get(id), 0).accessToken}`;
  return state;
}
async function serverFor(t) { const server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); }); return `http://127.0.0.1:${server.address().port}`; }
const form = (bytes = png) => { const body = new FormData(); body.append('file', new Blob([bytes], { type: 'image/png' }), 'fictional.png'); return body; };

test('real Mongoose atomic update validation accepts only repair/return-scoped photo writes', async () => {
  // Run Mongoose's actual update validator without mocking a model or contacting DB.
  for (const type of ['repair', 'return', { $in: ['repair', 'return'] }]) {
    const query = AssetRequest.findOneAndUpdate({ type }, { $push: { photos: oldPhoto } }, { runValidators: true, context: 'query' });
    await query.validate(query.getUpdate(), query.getOptions(), false);
  }
  for (const type of [undefined, 'new', { $in: ['new', 'repair'] }]) {
    const query = AssetRequest.findOneAndUpdate({ type }, { $push: { photos: oldPhoto } }, { runValidators: true, context: 'query' });
    await assert.rejects(query.validate(query.getUpdate(), query.getOptions(), false), /repair\/return/);
  }
});

test('two photos add safely; third is rejected before provider, without exposing keys', async t => {
  const s = setup(t);
  const first = await saveAssetPhoto(input()); const second = await saveAssetPhoto(input());
  assert.equal(first.photos.length, 1); assert.equal(second.photos.length, 2);
  assert.notEqual(second.photos[0]._id, second.photos[1]._id);
  assert.equal(JSON.stringify(second).includes('storageKey'), false);
  await assert.rejects(saveAssetPhoto(input()), status(409)); assert.equal(s.uploads.length, 2);
});
test('replacement preserves photo ID and the other photo; removal targets only its exact key', async t => {
  const s = setup(t, [oldPhoto]); await saveAssetPhoto(input());
  const otherId = s.request.photos[1]._id;
  const result = await saveAssetPhoto({ ...input(), photoId });
  assert.equal(String(result.photos[0]._id), photoId); assert.equal(s.request.photos[1]._id, otherId);
  assert.equal(s.operations.get(oldId).state, 'deleted');
  await removeAssetPhoto({ actorId: owner, requestId, photoId }); assert.equal(s.request.photos.length, 1);
  assert.equal(s.request.photos[0]._id, otherId);
  await assert.rejects(removeAssetPhoto({ actorId: owner, requestId, photoId }), status(404));
});
test('foreign/Admin/inactive/invalid/new-equipment access fails before provider', async t => {
  const s = setup(t);
  await assert.rejects(saveAssetPhoto({ ...input(), actorId: other }), status(404));
  await assert.rejects(saveAssetPhoto({ ...input(), actorId: admin }), status(403));
  await assert.rejects(saveAssetPhoto({ ...input(), photoId: 'invalid' }), status(400));
  s.accounts.get(owner).status = 'disabled'; await assert.rejects(saveAssetPhoto(input()), status(403));
  s.accounts.get(owner).status = 'active'; s.request.type = 'new'; await assert.rejects(saveAssetPhoto(input()), status(409));
  assert.equal(s.uploads.length, 0);
});
test('repair and return closed history is read-only for original owner/Admin and private after reissue', async t => {
  const s = setup(t, [oldPhoto]);
  for (const type of ['repair', 'return']) for (const closed of ['approved', 'rejected', 'cancelled', 'completed']) {
    s.request.type = type; s.request.status = closed;
    for (const actorId of [owner, admin]) { const file = await readAssetPhoto({ actorId, requestId, photoId }); const chunks = []; for await (const chunk of file.stream) chunks.push(chunk); assert.deepEqual(Buffer.concat(chunks), png); }
    await assert.rejects(readAssetPhoto({ actorId: other, requestId, photoId }), status(404));
    await assert.rejects(saveAssetPhoto({ ...input(), photoId }), status(409));
    await assert.rejects(removeAssetPhoto({ actorId: owner, requestId, photoId }), status(409));
  }
  assert.equal(s.deletes.length, 0);
});
test('missing parent/photo and forged IDs do not open provider streams', async t => {
  const s = setup(t);
  await assert.rejects(readAssetPhoto({ actorId: owner, requestId, photoId }), status(404));
  await assert.rejects(checkAssetPhotoAccess({ actorId: owner, requestId: 'invalid' }), status(400));
  s.request = null; await assert.rejects(readAssetPhoto({ actorId: owner, requestId, photoId }), status(404));
  assert.equal(s.reads.length, 0);
});
test('provider/intent failure preserves current photos and unresolved upload work', async t => {
  const s = setup(t, [oldPhoto]); s.failIntent = true; await assert.rejects(saveAssetPhoto(input()), /Intent failed/);
  assert.equal(s.uploads.length, 0); s.failIntent = false; s.uploadError = true;
  await assert.rejects(saveAssetPhoto(input()), status(502)); assert.equal(s.request.photos[0].storageKey, oldPhoto.storageKey);
  assert.equal([...s.operations.values()].at(-1).state, 'unknown'); assert.equal(s.deletes.length, 0);
});
test('reference/attachment/cleanup-journal failures roll back replacement and retain unused candidates', async t => {
  const s = setup(t, [oldPhoto]);
  for (const flag of ['failReference', 'failAttach', 'failCleanup']) {
    s[flag] = true; await assert.rejects(saveAssetPhoto({ ...input(), photoId })); s[flag] = false;
    assert.equal(s.request.photos[0].storageKey, oldPhoto.storageKey);
    assert.equal(s.operations.get(oldId).state, 'attached'); assert.equal([...s.operations.values()].at(-1).state, 'cleanup');
  }
  assert.equal(s.deletes.length, 0);
});
test('post-commit deletion failure preserves removal success and recoverable cleanup', async t => {
  const s = setup(t, [oldPhoto]); s.deleteError = true;
  assert.deepEqual(await removeAssetPhoto({ actorId: owner, requestId, photoId }), { photos: [] });
  assert.equal(s.operations.get(oldId).state, 'cleanup'); s.deleteError = false;
  await processFileCleanup({ id: oldId }); assert.equal(s.operations.get(oldId).state, 'deleted');
});
test('unknown commit never deletes a committed photo and retry does not repeat upload', async t => {
  const s = setup(t); s.unknownCommit = true; await assert.rejects(saveAssetPhoto(input()), /Unknown commit/);
  assert.equal(s.request.photos.length, 1); assert.equal([...s.operations.values()][0].state, 'attached');
  s.retryCommit = true; await saveAssetPhoto(input()); assert.equal(s.uploads.length, 2); assert.equal(s.request.photos.length, 2);
  assert.equal(s.deletes.length, 0);
});
test('decisions/cancellation and account disabling during upload prevent a late photo commit', async t => {
  const s = setup(t);
  for (const change of ['approved', 'rejected', 'cancelled', 'disabled']) {
    s.request.status = 'pending'; s.accounts.get(owner).status = 'active';
    s.afterUpload = () => { if (change === 'disabled') s.accounts.get(owner).status = change; else s.request.status = change; };
    await assert.rejects(saveAssetPhoto(input()), status(change === 'disabled' ? 403 : 409));
    assert.equal(s.request.photos.length, 0); assert.equal([...s.operations.values()].at(-1).state, 'cleanup');
  }
});
test('simultaneous additions contend on the database count predicate and only one second photo wins', async t => {
  const s = setup(t, [oldPhoto]); s.holdUploads = true;
  const held = new Promise(resolve => { s.onHeld = () => { if (s.held.length === 2) resolve(); }; });
  const a = saveAssetPhoto(input()), b = saveAssetPhoto(input()); const results = Promise.allSettled([a, b]); const winner = Promise.race([a, b]);
  await held; s.held[0].finish(); await winner; s.held[1].finish();
  const settled = await results; assert.equal(settled.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(settled.find(r => r.status === 'rejected').reason.statusCode, 409); assert.equal(s.request.photos.length, 2);
});
test('stale replace/remove cannot alter a newer version of the selected photo', async t => {
  const s = setup(t, [oldPhoto]); const fresh = oldPhoto.storageKey.replace(oldId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  s.afterUpload = () => { s.request.photos[0].storageKey = fresh; };
  await assert.rejects(saveAssetPhoto({ ...input(), photoId }), status(409)); assert.equal(s.request.photos[0].storageKey, fresh);
  s.request.photos[0].storageKey = oldPhoto.storageKey;
  s.afterAccessRead = () => { s.request.photos[0].storageKey = fresh; };
  await assert.rejects(removeAssetPhoto({ actorId: owner, requestId, photoId }), status(409)); assert.equal(s.deletes.length, 0);
});
test('untracked photo blocks destructive reference changes', async t => {
  const s = setup(t, [oldPhoto]); s.operations.clear();
  await assert.rejects(removeAssetPhoto({ actorId: owner, requestId, photoId }), status(409));
  assert.equal(s.request.photos.length, 1); assert.equal(s.deletes.length, 0);
});
test('four mounted photo endpoints require real cookies, stored ownership and trusted Origin before multipart', async t => {
  const s = setup(t); const base = await serverFor(t);
  for (const [method, path] of [['POST', basePath], ['GET', `${basePath}/${photoId}`], ['PUT', `${basePath}/${photoId}`], ['DELETE', `${basePath}/${photoId}`]]) {
    const r = await fetch(base + path, { method }); assert.equal(r.status, 401); await r.arrayBuffer();
  }
  for (const [id, headers, suffix, expected] of [[admin, {}, '', 403], [other, {}, '', 404], [owner, { Origin: 'https://foreign.invalid' }, '', 403], [owner, {}, '?storageKey=forged', 400]]) {
    const r = await fetch(base + basePath + suffix, { method: 'POST', headers: { Cookie: s.cookie(id), ...headers } }); assert.equal(r.status, expected); await r.arrayBuffer();
  }
  assert.equal(s.uploads.length, 0);
});
test('real cookie multipart add/replace/read/remove returns safe photo IDs, metadata and headers', async t => {
  const s = setup(t); const base = await serverFor(t); const headers = { Cookie: s.cookie(owner) };
  const added = await fetch(base + basePath, { method: 'POST', headers, body: form() }); assert.equal(added.status, 201);
  const data = (await added.json()).data; const url = data.photos[0].url; assert.equal(JSON.stringify(data).includes('storageKey'), false);
  const replaced = await fetch(base + url, { method: 'PUT', headers, body: form() }); assert.equal(replaced.status, 200); assert.equal((await replaced.json()).data.photos[0].url, url);
  const read = await fetch(base + url, { headers: { Cookie: s.cookie(admin) } }); assert.equal(read.status, 200);
  assert.equal(read.headers.get('cache-control'), 'no-store'); assert.equal(read.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(read.headers.get('content-disposition'), 'inline; filename="asset-photo.png"'); assert.equal(read.headers.get('set-cookie'), null); assert.equal(read.headers.get('location'), null);
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), png);
  const removed = await fetch(base + url, { method: 'DELETE', headers }); assert.equal(removed.status, 200); assert.deepEqual((await removed.json()).data.photos, []);
});
test('invalid/oversize/corrupt files and unsupported DELETE bodies do not reach provider', async t => {
  const s = setup(t, [oldPhoto]); const base = await serverFor(t); const headers = { Cookie: s.cookie(owner) };
  const extra = form(); extra.append('employeeId', other);
  for (const body of [form(Buffer.from('%PDF-1.4\ninvalid')), form(Buffer.alloc(2 * 1024 * 1024 + 1)), extra]) {
    const r = await fetch(base + basePath, { method: 'POST', headers, body }); assert.ok([400, 413].includes(r.status)); await r.arrayBuffer();
  }
  const r = await fetch(`${base}${basePath}/${photoId}`, { method: 'DELETE', headers: { ...headers, 'Content-Type': 'text/plain' }, body: 'forged' }); assert.equal(r.status, 400); await r.arrayBuffer();
  assert.equal(s.uploads.length + s.deletes.length, 0);
});
