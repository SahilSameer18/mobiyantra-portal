import assert from 'node:assert/strict';
import test from 'node:test';
import { Payslip } from '../src/modules/payslips/payslip.model.js';
import { Employee } from '../src/modules/employees/employee.model.js';
import { Company } from '../src/modules/organizations/organizations.model.js';
import { parsePayslipPublication, isPermittedPayslipPeriod, parsePayslipCorrection, parsePayslipWithdrawal,
  parsePayslipRepublication, parsePayslipListQuery, parsePayslipFileQuery, parsePayslipDetailQuery, validatePayslipRecord } from '../src/modules/payslips/payslip.validation.js';
import { getPayslipUploadContext, toEmployeePayslip, toAdminPayslip, toAdminPayslipDetails } from '../src/modules/payslips/payslip.service.js';

const employeeId = '100000000000000000000001', adminId = '100000000000000000000003', companyId = '200000000000000000000001';
const recordId = '500000000000000000000001';
const firstKey = 'cld:v1:test:payslip:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const secondKey = 'cld:v1:test:payslip:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const at = new Date('2026-01-01T01:00:00Z');
const status = code => error => error.statusCode === code;

// Server-created fictional snapshots. No provider or database write is performed.
function record() {
  return { _id: recordId, employeeId, year: 2000, month: 12, companySnapshot: { companyId, name: 'Recorded company' },
    status: 'published', currentVersion: 1, publishedAt: at, publishedBy: adminId, createdAt: at, updatedAt: at,
    versions: [{ number: 1, file: { storageKey: firstKey, mimeType: 'application/pdf', sizeBytes: 500 }, uploadedBy: adminId, uploadedAt: at, correctionReason: null }],
    history: [{ action: 'published', version: 1, actorId: adminId, at, reason: null }] };
}
function corrected() {
  const data = record(); data.currentVersion = 2;
  data.versions.push({ number: 2, file: { storageKey: secondKey, mimeType: 'application/pdf', sizeBytes: 600 }, uploadedBy: adminId, uploadedAt: at, correctionReason: 'Corrected PDF' });
  data.history.push({ action: 'corrected', version: 2, actorId: adminId, at, reason: 'Corrected PDF' }); return data;
}

test('publication accepts numeric/multipart periods and uses IST month/year boundaries', () => {
  assert.deepEqual(parsePayslipPublication({ employeeId, year: '2026', month: '01' }, { now: new Date('2026-01-10T00:00:00Z') }), { employeeId, year: 2026, month: 1 });
  assert.equal(parsePayslipPublication({ employeeId, year: 2000, month: 12 }).month, 12);
  assert.throws(() => parsePayslipPublication({ employeeId, year: 2026, month: 2 }, { now: new Date('2026-01-31T18:29:59Z') }), status(400));
  assert.equal(parsePayslipPublication({ employeeId, year: 2026, month: 2 }, { now: new Date('2026-01-31T18:30:00Z') }).month, 2);
  assert.equal(isPermittedPayslipPeriod(2027, 1, new Date('2026-12-31T18:29:59Z')), false);
  assert.equal(isPermittedPayslipPeriod(2027, 1, new Date('2026-12-31T18:30:00Z')), true);
});
test('publication rejects forged fields, malformed IDs, coercion traps and invalid periods', () => {
  const input = { employeeId, year: '2000', month: '12' };
  for (const extra of [{ actorId: adminId },{ status: 'published' },{ version: 1 },{ companySnapshot: {} },{ file: firstKey },{ storageKey: firstKey },{ amount: 100 },{ publishedAt: at }]) assert.throws(() => parsePayslipPublication({ ...input, ...extra }), status(400));
  for (const patch of [{ employeeId: 'invalid' },{ year: true },{ year: '' },{ year: '2e3' },{ month: ['12'] },{ month: {} },{ month: '1.5' },{ month: null },{ month: ' 1 ' },{ month: 13 },{ year: 9999 }]) assert.throws(() => parsePayslipPublication({ ...input, ...patch }), status(400));
});
test('mutation parsers require trimmed reasons, reject retargeting and keep republication explicit', () => {
  assert.deepEqual(parsePayslipCorrection({ correctionReason: ' fixed ' }), { correctionReason: 'fixed' });
  assert.equal(parsePayslipWithdrawal({ reason: 'x'.repeat(1000) }).reason.length, 1000);
  for (const value of ['', ' ', null, 4, ['x'], 'x'.repeat(1001)]) {
    assert.throws(() => parsePayslipCorrection({ correctionReason: value }), status(400));
    assert.throws(() => parsePayslipWithdrawal({ reason: value }), status(400));
  }
  assert.throws(() => parsePayslipCorrection({ correctionReason: 'fixed', employeeId }), status(400));
  assert.deepEqual(parsePayslipRepublication(), {});
  for (const value of [null, [], { status: 'published' }, { version: 1 }]) assert.throws(() => parsePayslipRepublication(value), status(400));
});
test('list/detail filters bound history and separate employee/Admin filters', () => {
  assert.deepEqual(parsePayslipListQuery(), { page: 1, limit: 20 });
  assert.equal(parsePayslipListQuery({ employeeId, status: 'withdrawn', year: '2000', month: '12' }, { admin: true }).status, 'withdrawn');
  for (const input of [{ employeeId },{ status: 'published' },{ month: '12' },{ page: ['1'] },{ page: '1.1' },{ page: '9007199254740991' },{ limit: '101' },{ year: { $gt: 1 } },{ year: 2000 },{ sortBy: 'file.storageKey' }]) assert.throws(() => parsePayslipListQuery(input), status(400));
  assert.deepEqual(parsePayslipDetailQuery({}, { admin: true }), { historyPage: 1, historyLimit: 20 });
  assert.deepEqual(parsePayslipDetailQuery(), {});
  assert.throws(() => parsePayslipDetailQuery({ historyPage: '1' }), status(400));
});
test('file options keep historical versions Admin-only and parse download strictly', () => {
  assert.deepEqual(parsePayslipFileQuery(), { download: false });
  assert.deepEqual(parsePayslipFileQuery({ version: '2', download: 'true' }, { admin: true }), { version: 2, download: true });
  assert.throws(() => parsePayslipFileQuery({ version: '1' }), status(403));
  for (const input of [{ download: true },{ download: 'yes' },{ version: '0' },{ version: '1.5' },{ version: ['1'] },{ storageKey: firstKey }]) assert.throws(() => parsePayslipFileQuery(input, { admin: true }), status(400));
});
test('monthly model declares private history, immutable identities and unique period without TTL', async () => {
  const data = validatePayslipRecord(record()); const document = new Payslip(data); await document.validate();
  assert.ok(Payslip.schema.indexes().some(([keys, options]) => JSON.stringify(keys) === JSON.stringify({ employeeId: 1, year: 1, month: 1 }) && options.unique === true && !options.partialFilterExpression));
  assert.ok(Payslip.schema.indexes().every(([, options]) => options.expireAfterSeconds === undefined));
  for (const path of ['employeeId','year','month','companySnapshot']) assert.equal(Payslip.schema.path(path).options.immutable, true);
  for (const path of ['versions','history','withdrawalReason']) assert.equal(Payslip.schema.path(path).options.select, false);
  assert.equal(Payslip.schema.options.optimisticConcurrency, true);
  assert.equal(validatePayslipRecord(document.toObject()).versions[0].file.storageKey, firstKey);
});
test('record validation rejects incomplete publication, wrong PDF metadata and invalid byte limits', () => {
  for (const patch of [{ year: 9999 },{ month: 13 },{ publishedAt: undefined },{ publishedBy: undefined },{ companySnapshot: undefined },{ versions: [] },{ history: [] },{ currentVersion: 0 }]) assert.throws(() => validatePayslipRecord({ ...record(), ...patch }), status(409));
  for (const patch of [{ mimeType: 'image/png' },{ storageKey: 'https://provider.invalid/file.pdf' },{ storageKey: firstKey.replace(':payslip:', ':leaveAttachment:') },{ sizeBytes: 0 },{ sizeBytes: 1.5 },{ sizeBytes: 5242881 }]) {
    const data = record(); Object.assign(data.versions[0].file, patch); assert.throws(() => validatePayslipRecord(data), status(409));
  }
  const data = record(); data.versions[0].file.sizeBytes = 5242880; assert.equal(validatePayslipRecord(data).versions[0].file.sizeBytes, 5242880);
});
test('record rules preserve sequence, distinct retained files and required correction reasons', () => {
  assert.equal(validatePayslipRecord(corrected()).currentVersion, 2);
  for (const mutate of [data => { data.currentVersion = 3; }, data => { data.versions[1].number = 3; }, data => { data.versions[1].file.storageKey = firstKey; }, data => { data.versions[1].correctionReason = null; }]) {
    const data = corrected(); mutate(data); assert.throws(() => validatePayslipRecord(data), status(409));
  }
});
test('withdrawn correction stays hidden until an explicit republish action', () => {
  const data = record(); data.status = 'withdrawn'; data.withdrawnAt = at; data.withdrawnBy = adminId; data.withdrawalReason = 'Wrong document';
  data.history.push({ action: 'withdrawn', version: 1, actorId: adminId, at, reason: 'Wrong document' });
  validatePayslipRecord(data);
  data.currentVersion = 2; data.versions.push(corrected().versions[1]); data.history.push(corrected().history[1]); validatePayslipRecord(data);
  data.status = 'published'; data.withdrawnAt = null; data.withdrawnBy = null; data.withdrawalReason = null;
  assert.throws(() => validatePayslipRecord(data), status(409));
  data.history.push({ action: 'republished', version: 2, actorId: adminId, at, reason: null }); validatePayslipRecord(data);
  data.history.push({ action: 'republished', version: 2, actorId: adminId, at, reason: null });
  assert.throws(() => validatePayslipRecord(data), status(409));
});
test('actual Mongoose query validation still enforces PDF schema during atomic appends', async () => {
  const version = corrected().versions[1];
  const query = Payslip.findOneAndUpdate({ _id: recordId }, { $push: { versions: version } }, { runValidators: true, context: 'query' });
  await query.validate(query.getUpdate(), query.getOptions(), false);
  const invalid = Payslip.findOneAndUpdate({ _id: recordId }, { $push: { versions: { ...version, file: { ...version.file, mimeType: 'image/jpeg' } } } }, { runValidators: true, context: 'query' });
  await assert.rejects(invalid.validate(invalid.getUpdate(), invalid.getOptions(), false));
});
test('employee mapping exposes current published metadata only, with no private keys or Admin history', () => {
  const data = { ...corrected(), __v: 99, passwordHash: 'private', withdrawalReason: 'private' }; const result = toEmployeePayslip(data);
  assert.equal(result.currentVersion, 2); assert.equal(result.company.name, 'Recorded company'); assert.equal(result.file.sizeBytes, 600);
  assert.equal(result.file.url, `/api/payslips/${recordId}/file`); assert.equal(result.file.downloadUrl, `/api/payslips/${recordId}/file?download=true`);
  for (const field of ['employeeId','versions','history','publishedBy','withdrawalReason','__v','passwordHash','storageKey','correctionReason']) assert.equal(JSON.stringify(result).includes(`"${field}"`), false);
  data.status = 'withdrawn'; assert.throws(() => toEmployeePayslip(data), status(404));
  const broken = record(); broken.versions = []; assert.throws(() => toEmployeePayslip(broken), status(409));
});
test('Admin history is bounded and newest-first without exposing keys or changing stored order', () => {
  const data = corrected(); const result = toAdminPayslipDetails(data, { historyPage: 1, historyLimit: 1 });
  assert.equal(result.employeeId, employeeId); assert.equal(result.versions.length, 1); assert.equal(result.versions[0].number, 2);
  assert.equal(result.history[0].action, 'corrected'); assert.equal(result.versionsPagination.total, 2);
  assert.match(result.versions[0].url, /\?version=2$/); assert.match(result.versions[0].downloadUrl, /version=2&download=true$/);
  assert.equal(data.versions[0].number, 1); assert.equal(JSON.stringify(result).includes('storageKey'), false);
  assert.equal(toAdminPayslipDetails(data, { historyPage: 3, historyLimit: 1 }).history.length, 0);
  assert.throws(() => toAdminPayslipDetails(data, { historyLimit: 101 }), status(400));
  assert.equal(toAdminPayslip({ ...data, status: 'withdrawn' }).status, 'withdrawn');
});

// Account/company reads are simulated here; source models are never mutated.
function accessFixture(t) {
  const state = { actor: { _id: adminId, role: 'admin', status: 'active' }, employee: { _id: employeeId, role: 'employee', status: 'active', company: companyId }, company: { _id: companyId, name: 'Recorded company', isActive: false }, reads: 0 };
  t.mock.method(Employee, 'findById', id => ({ select() { return this; }, lean: async () => { state.reads++; return id === adminId ? state.actor : state.employee; } }));
  t.mock.method(Company, 'findById', id => { assert.equal(String(id), companyId); return { select() { return this; }, lean: async () => state.company }; });
  return state;
}
test('preflight separates active Admin from active/disabled recipient and preserves an inactive company reference', async t => {
  const state = accessFixture(t);
  for (const recipientStatus of ['active','disabled']) {
    state.employee.status = recipientStatus;
    assert.deepEqual(await getPayslipUploadContext({ actorId: adminId, employeeId }), { actorId: adminId, employeeId, companySnapshot: { companyId, name: 'Recorded company' } });
  }
});
test('preflight rejects invalid IDs, unauthorized actors, ineligible recipients and missing records', async t => {
  const state = accessFixture(t); const run = () => getPayslipUploadContext({ actorId: adminId, employeeId });
  await assert.rejects(getPayslipUploadContext({ actorId: 'invalid', employeeId }), status(400)); assert.equal(state.reads, 0);
  state.actor.role = 'employee'; await assert.rejects(run(), status(403));
  state.actor.role = 'admin'; state.actor.status = 'disabled'; await assert.rejects(run(), status(403)); state.actor.status = 'active';
  for (const targetStatus of ['pending','rejected']) { state.employee.status = targetStatus; await assert.rejects(run(), status(409)); }
  state.employee.status = 'active'; state.employee.role = 'admin'; await assert.rejects(run(), status(409));
  state.employee.role = 'employee'; state.company = null; await assert.rejects(run(), status(409));
  state.employee = null; await assert.rejects(run(), status(404)); state.actor = null; await assert.rejects(run(), status(404));
});
