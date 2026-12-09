import assert from 'node:assert/strict';
import { once } from 'node:events';
import { before, after, test } from 'node:test';
import mongoose from 'mongoose';
import { Employee } from '../src/modules/employees/employee.model.js';
import { Leave } from '../src/modules/leave/leave.model.js';
import { createCalendarSnapshot } from '../src/modules/leave/leave.calculations.js';
import { getTodayIST } from '../src/utils/dates.js';
import { parseCsv } from './helpers/csv.js';

Object.assign(process.env, { NODE_ENV: 'test', MONGODB_URI: 'mongodb://127.0.0.1:27017/hrms_test',
  CLIENT_ORIGIN: 'http://localhost:5173', JWT_SECRET: 'a'.repeat(64) });
const { default: app } = await import('../src/app.js');
const { AuthSession } = await import('../src/modules/auth/auth.model.js');
const { issueSessionTokens } = await import('../src/modules/auth/auth.session.js');
const ownerId = '100000000000000000000001';
const adminId = '100000000000000000000002';
const otherId = '100000000000000000000003';
const range = 'from=2028-02-01&to=2028-02-29';
const ownPath = '/reports/leave/me';
const adminPath = '/reports/leave/employees/' + ownerId;
let server, base;
before(async () => { server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); base = 'http://127.0.0.1:' + server.address().port + '/api'; });
after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));

function setup(t) {
  const people = new Map([
    [ownerId, { _id: ownerId, fullName: 'Fictional Report Owner', email: 'PRIVATE OWNER EMAIL', role: 'employee', status: 'active', joinDate: '2020-01-01', passwordVersion: 0 }],
    [adminId, { _id: adminId, fullName: 'Fictional Admin', role: 'admin', status: 'active', passwordVersion: 0 }],
    [otherId, { _id: otherId, fullName: 'Fictional Other', role: 'employee', status: 'active', joinDate: '2020-01-01', passwordVersion: 0 }],
  ]);
  const sessions = new Map([...people.keys()].map((id, index) => [id, {
    _id: '70000000000000000000000' + (index + 1), employeeId: id, passwordVersion: 0,
    refreshGeneration: 0, expiresAt: new Date(Date.now() + 60000),
  }]));
  const state = { people, sessions, revoked: false, failSource: false, sourceReads: 0, rows: [] };
  for (const [index, status] of ['approved', 'approved', 'pending', 'rejected', 'cancelled'].entries()) {
    const date = '2028-02-' + String(7 + index).padStart(2, '0');
    state.rows.push({ _id: new mongoose.Types.ObjectId('50000000000000000000000' + (index + 1)), employeeId: ownerId,
      type: index === 1 || index === 3 ? 'permission' : 'paid', status, startDate: date, endDate: date,
      days: 1, createdAt: new Date('2028-01-01T04:30:00.000Z'), reason: 'PRIVATE REASON', __v: 4,
      remark: 'PRIVATE REMARK', decisionEmail: { to: 'PRIVATE EMAIL' }, attachment: { storageKey: 'PRIVATE KEY' },
      calendarSnapshot: createCalendarSnapshot({ departmentId: '300000000000000000000001', workingDays: [1, 2, 3, 4, 5],
        officeClosedDates: [], startDate: date, endDate: date }),
    });
  }
  const session = {};
  let inTransaction = false;
  const query = read => {
    let attached = false, cap = Infinity;
    const result = {
      select: () => result, lean: () => result,
      session: supplied => { assert.equal(supplied, session); attached = true; return result; },
      sort: () => result, limit: value => { cap = value; return result; },
      then: (resolve, reject) => Promise.resolve().then(() => {
        if (inTransaction) assert.ok(attached, 'Source uses its snapshot session');
        const value = read(); return Array.isArray(value) ? value.slice(0, cap) : value;
      }).then(resolve, reject),
    };
    return result;
  };
  t.mock.method(mongoose.connection, 'transaction', async callback => {
    inTransaction = true;
    try { return await callback(session); } finally { inTransaction = false; }
  });
  t.mock.method(Employee, 'findById', id => query(() => people.get(String(id)) ?? null));
  t.mock.method(AuthSession, 'findOne', filter => query(() => state.revoked ? null : sessions.get(String(filter.employeeId)) ?? null));
  t.mock.method(Leave, 'find', filter => {
    state.sourceReads++;
    return query(() => {
      if (state.failSource) throw new Error('PRIVATE DATABASE CONNECTION DETAILS');
      return state.rows.filter(row => String(row.employeeId) === String(filter.employeeId)
        && (!filter.startDate || row.startDate <= filter.startDate.$lte)
        && (!filter.endDate || row.endDate >= filter.endDate.$gte)
        && (!filter.type || row.type === filter.type) && (!filter.status || row.status === filter.status))
        .sort((a, b) => b.createdAt - a.createdAt || String(b._id).localeCompare(String(a._id)));
    });
  });
  state.cookie = id => `hrms_session=${issueSessionTokens(sessions.get(id), 0).accessToken}`;
  return state;
}

async function read(path, cookie, expected = 200) {
  const response = await fetch(base + path, { headers: cookie ? { Cookie: cookie } : {} });
  const json = await response.json();
  assert.equal(response.status, expected, path + ': ' + json.message);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return json;
}

test('both report routes require real login cookies and never cache denied responses', async () => {
  for (const path of [ownPath, adminPath]) await read(path, undefined, 401);
});

test('report role guards deny Admin self-service and employees using the Admin route', async t => {
  const state = setup(t);
  await read(ownPath, state.cookie(adminId), 403);
  await read(adminPath, state.cookie(ownerId), 403);
  await read(adminPath, state.cookie(otherId), 403);
  assert.equal(state.sourceReads, 0);
});

test('invalid/expired/revoked/password-invalidated and inactive sessions cannot reach reporting', async t => {
  const state = setup(t);
  const cookie = state.cookie(ownerId);
  await read(ownPath, 'hrms_session=invalid', 401);
  const expired = issueSessionTokens({ ...state.sessions.get(ownerId), expiresAt: new Date(Date.now() - 1000) }, 0);
  await read(ownPath, `hrms_session=${expired.accessToken}`, 401);
  state.revoked = true; await read(ownPath, cookie, 401); state.revoked = false;
  state.people.get(ownerId).passwordVersion = 1; await read(ownPath, cookie, 401);
  state.people.get(ownerId).passwordVersion = 0;
  state.people.get(ownerId).status = 'disabled'; await read(ownPath, cookie, 403);
  assert.equal(state.sourceReads, 0);
});

test('own JSON report exposes only a safe detail page and complete totals/charts', async t => {
  const state = setup(t);
  const json = await read(ownPath + '?' + range + '&limit=2', state.cookie(ownerId));
  assert.equal(json.success, true);
  assert.equal(json.data.employee._id, ownerId);
  assert.equal(json.data.requests.length, 2);
  assert.equal(json.data.summary.totalRequests, 5);
  assert.equal(json.data.charts.monthlyRequests[0].totalRequests, 5);
  assert.deepEqual(json.data.charts.leaveTypeUsage.items.map(item => item.percentage), [50, 50]);
  assert.deepEqual(json.pagination, { page: 1, limit: 2, total: 5, totalPages: 3 });
  assert.equal('rows' in json.data, false);
  assert.equal('pagination' in json.data, false);
  assert.ok(!JSON.stringify(json).includes('PRIVATE'));
  assert.deepEqual(Object.keys(json.data.requests[0]).sort(), ['_id', 'type', 'status', 'startDate', 'endDate', 'requestWorkingDays', 'approvedWorkingDaysInPeriod', 'appliedAt'].sort());
});

test('Admin and owner get the same report scope and data for the same employee', async t => {
  const state = setup(t);
  const own = await read(ownPath + '?' + range, state.cookie(ownerId));
  const admin = await read(adminPath + '?' + range, state.cookie(adminId));
  assert.deepEqual(admin.data.summary, own.data.summary);
  assert.deepEqual(admin.data.charts, own.data.charts);
  assert.deepEqual(admin.data.requests, own.data.requests);
});

test('later/out-of-range pages preserve complete totals and stable newest-first ID ordering', async t => {
  const state = setup(t), cookie = state.cookie(ownerId);
  const first = await read(ownPath + '?' + range + '&limit=2', cookie);
  const second = await read(ownPath + '?' + range + '&limit=2&page=2', cookie);
  assert.deepEqual(first.data.requests.map(row => row._id), ['500000000000000000000005', '500000000000000000000004']);
  assert.deepEqual(second.data.requests.map(row => row._id), ['500000000000000000000003', '500000000000000000000002']);
  const empty = await read(ownPath + '?' + range + '&limit=2&page=99', cookie);
  assert.deepEqual(empty.data.requests, []);
  assert.equal(empty.data.availability.isEmpty, false);
  assert.equal(empty.data.availability.canExport, true);
  assert.equal(empty.pagination.total, 5);
  assert.deepEqual(empty.data.summary, first.data.summary);
});

test('type/status/date filters are consistent across summaries/charts/details and not current balance', async t => {
  const state = setup(t);
  const json = await read(ownPath + '?' + range + '&type=permission&status=approved', state.cookie(ownerId));
  assert.equal(json.data.requests.length, 1);
  assert.equal(json.data.summary.totalRequests, 1);
  assert.equal(json.data.summary.permissionApprovedDays, 1);
  assert.equal(json.data.summary.pending, 0);
  assert.equal(json.data.currentBalance.data.paidUsedDays, 1);
  assert.deepEqual(json.data.charts.leaveTypeUsage.items.map(item => item.percentage), [0, 100]);
});

test('default reporting period is the current IST year and custom filter errors stay clear', async t => {
  const state = setup(t), cookie = state.cookie(ownerId);
  const json = await read(ownPath, cookie), year = getTodayIST().slice(0, 4);
  assert.deepEqual(json.data.period, { from: year + '-01-01', to: year + '-12-31', timezone: 'Asia/Kolkata' });
  for (const query of ['from=2028-02-01', range + '&page=0', range + '&limit=101', range + '&status=all',
    range + '&type[$ne]=paid', range + '&page=1&page=2', range + '&actorId=' + adminId,
    range + '&employeeId=' + otherId, 'from=2028-02-30&to=2028-03-01', 'from=2028-01-01&to=2029-01-01']) {
    await read(ownPath + '?' + query, cookie, 400);
  }
});

test('Admin bad/missing/unsupported targets return errors instead of successful empty reports', async t => {
  const state = setup(t), cookie = state.cookie(adminId);
  await read('/reports/leave/employees/bad?' + range, cookie, 400);
  await read('/reports/leave/employees/900000000000000000000000?' + range, cookie, 404);
  await read('/reports/leave/employees/' + adminId + '?' + range, cookie, 404);
  state.people.get(ownerId).status = 'pending'; await read(adminPath + '?' + range, cookie, 403);
});

test('disabled target history stays available to Admin with explicit unavailable balance', async t => {
  const state = setup(t); state.people.get(ownerId).status = 'disabled';
  const json = await read(adminPath + '?' + range, state.cookie(adminId));
  assert.equal(json.data.summary.totalRequests, 5);
  assert.equal(json.data.currentBalance.status, 'unavailable');
  assert.equal(json.data.currentBalance.reason, 'employee_disabled');
  assert.equal(json.data.currentBalance.data, null);
});

test('empty/no-approved-days/missing-join cases retain useful report states', async t => {
  const state = setup(t), cookie = state.cookie(ownerId);
  const pending = await read(ownPath + '?' + range + '&status=pending', cookie);
  assert.equal(pending.data.availability.isEmpty, false);
  assert.equal(pending.data.availability.hasApprovedDays, false);
  assert.equal(pending.data.charts.leaveTypeUsage.items[0].percentage, null);
  const empty = await read(ownPath + '?' + range + '&status=rejected&type=paid', cookie);
  assert.equal(empty.data.availability.isEmpty, true);
  assert.equal(empty.data.availability.canExport, false);
  assert.equal(empty.data.requests.length, 0);
  state.people.get(ownerId).joinDate = null;
  const noJoin = await read(ownPath + '?' + range, cookie);
  assert.equal(noJoin.data.currentBalance.reason, 'joining_date_missing');
});

test('partial legacy allocation returns reconciliation; unexpected source errors hide private details', async t => {
  const state = setup(t), cookie = state.cookie(ownerId);
  state.rows[0].calendarSnapshot = null;
  state.rows[0].endDate = '2028-02-08'; state.rows[0].days = 2;
  await read(ownPath + '?from=2028-02-08&to=2028-02-09', cookie, 409);
  state.failSource = true;
  const failure = await read(ownPath + '?' + range, cookie, 500);
  assert.deepEqual(failure, { success: false, message: 'Internal server error' });
});

test('oversized JSON and CSV results fail clearly without partial attachments', async t => {
  const state = setup(t), cookie = state.cookie(ownerId);
  state.rows = Array(5001).fill(state.rows[0]);
  await read(ownPath + '?' + range, cookie, 413);
  await read(ownPath + '/export?' + range, cookie, 413);
  await read(adminPath + '/export?' + range, state.cookie(adminId), 413);
});

async function csv(path, cookie) {
  const response = await fetch(base + path, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-type'), /^text\/csv; charset=utf-8$/);
  assert.match(response.headers.get('content-disposition'), /^attachment; filename="leave-report_\d{4}-\d{2}-\d{2}_to_\d{4}-\d{2}-\d{2}\.csv"$/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  return parseCsv(Buffer.from(await response.arrayBuffer()).toString('utf8'));
}

test('own/Admin CSV includes every match and reconciles to paginated JSON/chart data', async t => {
  const state = setup(t), ownerCookie = state.cookie(ownerId);
  const json = await read(ownPath + '?' + range + '&page=99&limit=1', ownerCookie);
  const own = await csv(ownPath + '/export?' + range, ownerCookie);
  const admin = await csv(adminPath + '/export?' + range, state.cookie(adminId));
  assert.equal(json.data.requests.length, 0);
  assert.equal(own.rows.length, json.data.summary.totalRequests);
  assert.equal(admin.rows.length, own.rows.length);
  for (const status of ['pending', 'approved', 'rejected', 'cancelled']) {
    assert.equal(own.rows.filter(row => row.Status === status).length, json.data.summary[status]);
  }
  for (const [label, field] of [['Paid', 'paidApprovedDays'], ['Permission', 'permissionApprovedDays']]) {
    assert.equal(own.rows.filter(row => row['Leave Type'] === label).reduce((sum, row) => sum + Number(row['Approved Working Days In Period']), 0), json.data.summary[field]);
  }
  assert.deepEqual(own.rows.map(row => row['Request ID']), admin.rows.map(row => row['Request ID']));
  assert.ok(!JSON.stringify(own).includes('PRIVATE'));
});

test('CSV routes enforce session/role/target access and strict non-paginated filters', async t => {
  const state = setup(t), cookie = state.cookie(ownerId);
  for (const path of [ownPath + '/export', adminPath + '/export']) await read(path, undefined, 401);
  await read(ownPath + '/export?' + range, state.cookie(adminId), 403);
  await read(adminPath + '/export?' + range, cookie, 403);
  for (const suffix of ['page=1', 'limit=20', 'status=all', 'type=paid&type=permission', 'actorId=' + adminId, 'format=pdf']) {
    await read(ownPath + '/export?' + range + '&' + suffix, cookie, 400);
  }
  await read('/reports/leave/employees/bad/export?' + range, state.cookie(adminId), 400);
  state.revoked = true; await read(ownPath + '/export?' + range, cookie, 401);
});

test('filtered zero-Approved-day CSV works; an empty selection gives JSON 409 without attachment headers', async t => {
  const state = setup(t), cookie = state.cookie(ownerId);
  const pending = await csv(ownPath + '/export?' + range + '&status=pending', cookie);
  assert.equal(pending.rows.length, 1);
  assert.equal(pending.rows[0].Status, 'pending');
  assert.equal(pending.rows[0]['Approved Working Days In Period'], '0');
  const response = await fetch(base + ownPath + '/export?' + range + '&status=pending&type=permission', { headers: { Cookie: cookie } });
  assert.equal(response.status, 409);
  assert.equal(response.headers.get('content-disposition'), null);
  assert.match(response.headers.get('content-type'), /application\/json/);
});

test('Admin can export disabled target history while inactive actors cannot export', async t => {
  const state = setup(t); state.people.get(ownerId).status = 'disabled';
  assert.equal((await csv(adminPath + '/export?' + range, state.cookie(adminId))).rows.length, 5);
  await read(ownPath + '/export?' + range, state.cookie(ownerId), 403);
});

test('CSV handles dangerous/multiline identity and returns safe JSON for data/source/byte failures', async t => {
  const state = setup(t), cookie = state.cookie(ownerId);
  state.people.get(ownerId).fullName = '=SUM(1), "नमस्ते"\r\nSecond line';
  const parsed = await csv(ownPath + '/export?' + range, cookie);
  assert.equal(parsed.rows[0]['Employee Name'], "'" + state.people.get(ownerId).fullName);
  state.rows[0].calendarSnapshot = null; state.rows[0].endDate = '2028-02-08'; state.rows[0].days = 2;
  await read(ownPath + '/export?from=2028-02-08&to=2028-02-09', cookie, 409);
  state.failSource = true;
  const failure = await read(ownPath + '/export?' + range, cookie, 500);
  assert.equal(failure.message, 'Internal server error');
  state.failSource = false;
  state.people.get(ownerId).fullName = 'A'.repeat(3 * 1024 * 1024);
  const tooLarge = await fetch(base + ownPath + '/export?' + range + '&status=pending', { headers: { Cookie: cookie } });
  assert.equal(tooLarge.status, 200, 'One row still fits');
  await tooLarge.arrayBuffer();
  const oversized = await fetch(base + ownPath + '/export?' + range, { headers: { Cookie: cookie } });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.headers.get('content-disposition'), null);
  assert.equal((await oversized.json()).success, false);
});
