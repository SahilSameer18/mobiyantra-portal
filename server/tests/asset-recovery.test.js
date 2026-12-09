import './helpers/auth.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { before, after, test } from 'node:test';
import mongoose from 'mongoose';
import app from '../src/app.js';
import { Employee } from '../src/modules/employees/employee.model.js';
import { Asset } from '../src/modules/assets/asset.model.js';
import { AssetAssignment } from '../src/modules/assets/asset-assignment.model.js';
import { AssetRequest } from '../src/modules/assets/asset-request.model.js';
import { AssetCategory } from '../src/modules/assets/asset-category.model.js';
import { AuthSession } from '../src/modules/auth/auth.model.js';
import { issueSessionTokens } from '../src/modules/auth/auth.session.js';
import { parseAssetRecovery } from '../src/modules/assets/asset.validation.js';
import { recoverAsset } from '../src/modules/assets/asset.service.js';

const adminId = '100000000000000000000001', holderId = '100000000000000000000002';
const assetId = '900000000000000000000001', assignmentId = '700000000000000000000001';
const categoryId = '800000000000000000000001', requestId = '600000000000000000000001';
const body = { assignmentId, received: true, reason: 'Equipment physically received' };
const call = input => recoverAsset({ actorId: adminId, assetId, input: input ?? body });
const status = code => error => error.statusCode === code;
let server, base;
before(async () => { server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); base = `http://127.0.0.1:${server.address().port}/api/assets/${assetId}/recover`; });
after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));

function setup(t, { type, requestStatus = 'pending', holderStatus = 'active' } = {}) {
  const state = {
    actor: { _id: adminId, fullName: 'Fictional Admin', role: 'admin', status: 'active', passwordVersion: 0 },
    holder: { _id: holderId, role: 'employee', status: holderStatus },
    asset: { _id: assetId, assetTag: 'AST-000001', name: 'Fictional Laptop', categoryId, currentAssignmentId: assignmentId },
    assignment: { _id: assignmentId, assetId, employeeId: holderId, returnedAt: null },
    requests: type ? [{ _id: requestId, employeeId: holderId, assetId, assignmentId, categoryId, type, status: requestStatus,
      description: 'Fictional request', decidedBy: requestStatus === 'approved' ? adminId : null,
      decidedAt: requestStatus === 'approved' ? new Date('2026-01-01') : null, remark: 'Original remark',
      photos: [{ _id: '500000000000000000000001', storageKey: 'SECRET KEY', mimeType: 'image/png', sizeBytes: 68, uploadedAt: new Date() }] }] : [],
    failClose: false, failRequest: false, actorChanged: false,
  };
  const session = {}, savedKeys = ['actor', 'holder', 'asset', 'assignment', 'requests'];
  const query = value => {
    const result = Promise.resolve(value);
    for (const method of ['select', 'lean', 'limit', 'session']) result[method] = () => result;
    return result;
  };
  t.mock.method(mongoose.connection, 'transaction', async callback => {
    const before = Object.fromEntries(savedKeys.map(key => [key, structuredClone(state[key])]));
    try { return await callback(session); } catch (error) { Object.assign(state, before); throw error; }
  });
  for (const Model of [Asset, AssetAssignment, AssetRequest]) t.mock.method(Model, 'init', async () => {});
  t.mock.method(Employee, 'findById', () => query(state.actor));
  t.mock.method(Employee, 'findOneAndUpdate', (filter, update, options) => {
    assert.equal(options.session, session); assert.deepEqual(update, { $inc: { __v: 1 } });
    if (filter._id === adminId) return query(state.actorChanged || state.actor?.role !== 'admin' || state.actor?.status !== 'active' ? null : state.actor);
    return query(state.holder);
  });
  t.mock.method(Asset, 'findById', () => query(state.asset));
  t.mock.method(AssetAssignment, 'findById', () => query(state.assignment));
  t.mock.method(AssetCategory, 'findById', () => query({ _id: categoryId, name: 'Retained inactive category', isActive: false }));
  t.mock.method(Asset, 'findOneAndUpdate', (filter, update, options) => {
    assert.equal(options.session, session);
    if (state.asset?.currentAssignmentId !== filter.currentAssignmentId) return query(null);
    Object.assign(state.asset, update.$set); return query({ ...state.asset });
  });
  t.mock.method(AssetAssignment, 'findOneAndUpdate', (filter, update, options) => {
    assert.equal(options.session, session);
    assert.equal(filter.employeeId, holderId);
    if (state.failClose || state.assignment?.returnedAt != null) return query(null);
    Object.assign(state.assignment, update.$set); return query({ ...state.assignment });
  });
  t.mock.method(AssetRequest, 'find', filter => query(state.requests.filter(row => row.assetId === filter.assetId
    && row.assignmentId === filter.assignmentId && filter.type.$in.includes(row.type) && filter.status.$in.includes(row.status))));
  t.mock.method(AssetRequest, 'findOneAndUpdate', (filter, update, options) => {
    assert.equal(options.session, session);
    const row = state.requests.find(row => row._id === filter._id && row.status === filter.status);
    if (state.failRequest || !row) return query(null);
    Object.assign(row, update.$set); return query({ ...row });
  });
  const auth = { _id: '400000000000000000000001', employeeId: adminId, passwordVersion: 0,
    refreshGeneration: 0, expiresAt: new Date(Date.now() + 60000) };
  t.mock.method(AuthSession, 'findOne', () => query(auth));
  state.cookie = `hrms_session=${issueSessionTokens(auth, 0).accessToken}`;
  return state;
}

test('recovery requires the exact assignment, literal receipt and a bounded reason', () => {
  assert.equal(parseAssetRecovery({ ...body, reason: '  Received  ' }).reason, 'Received');
  assert.equal(parseAssetRecovery({ ...body, reason: 'x'.repeat(1000) }).reason.length, 1000);
  for (const value of [undefined, {}, { ...body, assignmentId: 'bad' }, { ...body, received: false }, { ...body, received: 'true' },
    { ...body, reason: ' ' }, { ...body, reason: 'x'.repeat(1001) }, { ...body, employeeId: holderId }, { ...body, returnedBy: adminId }]) {
    assert.throws(() => parseAssetRecovery(value), status(400));
  }
});

for (const holderStatus of ['active', 'disabled']) test(`Admin receives from ${holderStatus} holder with no open request`, async t => {
  const state = setup(t, { holderStatus }); const result = await call();
  assert.equal(result.asset.assignmentStatus, 'available'); assert.equal(result.asset.currentAssignmentId, null);
  assert.equal(result.request, null); assert.equal(result.receipt.employeeId, holderId);
  assert.equal(result.receipt.method, 'admin_recovery'); assert.equal(state.assignment.returnReason, body.reason);
  assert.equal(state.assignment.returnedBy, adminId); assert.ok(state.assignment.returnedAt instanceof Date);
  assert.equal(result.asset.category.isActive, false);
  assert.doesNotMatch(JSON.stringify(result), /__v|SECRET/);
});

for (const type of ['return', 'repair']) for (const requestStatus of ['pending', 'approved']) {
  test(`receipt handles ${requestStatus} ${type} with explicit recovery history`, async t => {
    const state = setup(t, { type, requestStatus }); const original = structuredClone(state.requests[0]);
    const result = await call();
    assert.equal(result.request.status, type === 'return' ? 'completed' : 'cancelled');
    assert.equal(result.request.decidedBy, original.decidedBy); assert.deepEqual(result.request.decidedAt, original.decidedAt);
    assert.equal(result.request.remark, original.remark); assert.equal(result.request.recovery.receivedBy, adminId);
    assert.equal(result.request.recovery.reason, body.reason);
    assert.equal(state.requests[0].photos[0].storageKey, 'SECRET KEY');
    assert.equal(result.request.photos.length, 1); assert.doesNotMatch(JSON.stringify(result), /SECRET/);
    if (type === 'return') assert.equal(result.request.completedBy, adminId);
    else assert.ok(result.request.cancelledAt instanceof Date);
  });
}

test('repeat receipt and an old assignment cannot release a reissued item', async t => {
  const state = setup(t); await call(); await assert.rejects(call(), status(409));
  state.asset.currentAssignmentId = '700000000000000000000099';
  await assert.rejects(call(), status(409)); assert.equal(state.asset.currentAssignmentId, '700000000000000000000099');
});

test('missing or inconsistent assignment and invalid holder states fail safely', async t => {
  const state = setup(t); const original = structuredClone(state.assignment);
  for (const row of [null, { ...original, assetId: '900000000000000000000099' }, { ...original, returnedAt: new Date() }]) {
    state.assignment = row; await assert.rejects(call(), status(409)); assert.equal(state.asset.currentAssignmentId, assignmentId);
  }
  state.assignment = original;
  for (const holder of [null, { role: 'employee', status: 'pending' }, { role: 'employee', status: 'rejected' }, { role: 'admin', status: 'active' }]) {
    state.holder = holder; await assert.rejects(call(), status(409));
  }
  state.asset = null; await assert.rejects(call(), status(404));
});

test('lost conditional updates roll back assignment, availability and request state', async t => {
  const state = setup(t, { type: 'return' }); state.failClose = true;
  await assert.rejects(call(), status(409)); assert.equal(state.asset.currentAssignmentId, assignmentId); assert.equal(state.assignment.returnedAt, null);
  state.failClose = false; state.failRequest = true;
  await assert.rejects(call(), status(409)); assert.equal(state.asset.currentAssignmentId, assignmentId);
  assert.equal(state.assignment.returnedAt, null); assert.equal(state.requests[0].status, 'pending');
});

test('closed requests and requests for another assignment remain unchanged', async t => {
  const state = setup(t, { type: 'repair', requestStatus: 'completed' });
  state.requests.push({ ...state.requests[0], _id: '600000000000000000000099', assignmentId: '700000000000000000000099', status: 'approved' });
  const before = structuredClone(state.requests); await call(); assert.deepEqual(state.requests, before);
});

test('corrupt multiple open requests or a mismatched request owner causes rollback', async t => {
  const state = setup(t, { type: 'repair' }); state.requests.push({ ...state.requests[0], _id: '600000000000000000000099', type: 'return' });
  await assert.rejects(call(), status(409)); assert.equal(state.asset.currentAssignmentId, assignmentId);
  state.requests.pop(); state.requests[0].employeeId = '100000000000000000000099';
  await assert.rejects(call(), status(409)); assert.equal(state.assignment.returnedAt, null);
});

test('Admin state is rechecked in the transaction and denied roles cannot recover', async t => {
  const state = setup(t); state.actorChanged = true; await assert.rejects(call(), status(403));
  state.actorChanged = false;
  for (const actor of [null, { role: 'employee', status: 'active' }, { role: 'admin', status: 'disabled' }]) {
    state.actor = actor; await assert.rejects(call(), status(actor ? 403 : 404));
  }
});

test('real HTTP route enforces login, role, Origin, strict input and safe receipt output', async t => {
  const state = setup(t);
  async function request(expected, cookie = state.cookie, input = body, headers = {}, suffix = '') {
    const response = await fetch(base + suffix, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: JSON.stringify(input) });
    const json = await response.json(); assert.equal(response.status, expected, json.message);
    assert.equal(response.headers.get('cache-control'), 'no-store'); return json;
  }
  await request(401, null); await request(403, state.cookie, body, { Origin: 'https://foreign.example' });
  state.actor.role = 'employee'; await request(403); state.actor.role = 'admin';
  await request(400, state.cookie, { ...body, received: false }); await request(400, state.cookie, body, {}, '?employeeId=' + holderId);
  const json = await request(200); assert.equal(json.data.receipt.method, 'admin_recovery'); await request(409);
});
