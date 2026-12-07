import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose, { Types } from 'mongoose';
import { AttendanceCorrection } from '../src/modules/attendance/attendance-correction.model.js';
import { Attendance } from '../src/modules/attendance/attendance.model.js';
import { getTodayIST } from '../src/utils/dates.js';
import { addEmployee, adminEmail, first, login, matches, query, request } from './helpers/api-test-fixture.js';

test('attendance punch-in checks login, role, location and the one-punch-per-day rule', async ({ mock }) => {
  const employee = addEmployee();
  addEmployee({ email: adminEmail, role: 'admin' });
  const records = new Map();
  mock.method(Attendance, 'init', async () => {});
  mock.method(Attendance, 'create', async (fields) => {
    const key = `${fields.employeeId}/${fields.date}`;
    if (records.has(key)) {
      throw Object.assign(new Error('Duplicate punch'), { code: 11000, keyPattern: { employeeId: 1, date: 1 } });
    }
    const record = { _id: new Types.ObjectId().toString(), ...fields };
    records.set(key, record);
    return record;
  });

  const location = { latitude: 28.56942247067536, longitude: 77.32354018403984, accuracy: 10 };
  const punch = (status, cookies, body = location, requestOrigin) => request('/attendance/punch-in', status, {
    method: 'POST', body, cookies, requestOrigin,
  });
  await punch(401);
  const admin = await login(200, adminEmail);
  await punch(403, admin.cookies);
  const { cookies } = await login(200);
  await punch(403, cookies, location, 'https://unrelated.example');
  await punch(400, cookies, { ...location, latitude: 91 });
  await punch(400, cookies, { ...location, employeeId: admin.json.data._id });
  await punch(422, cookies, { ...location, accuracy: 51 });
  await punch(403, cookies, { ...location, latitude: location.latitude + 0.002 });
  assert.equal(records.size, 0);

  const { json } = await punch(201, cookies);
  assert.equal(json.data.status, 'punched_in');
  assert.equal(json.data.punchOutAt, null);
  assert.equal(json.data.workedMinutes, 0);
  assert.equal(json.data.date, getTodayIST(new Date(json.data.punchInAt)));
  assert.ok(records.has(`${employee._id}/${json.data.date}`));
  await punch(409, cookies);
  assert.equal(records.size, 1);
});

test('attendance punch-out closes only the signed-in employee’s open IST-day record', async ({ mock }) => {
  const employee = addEmployee();
  const other = addEmployee({ email: 'other@example.test' });
  addEmployee({ email: adminEmail, role: 'admin' });
  const date = getTodayIST();
  const openRecord = {
    _id: new Types.ObjectId().toString(), employeeId: other._id, date, punchInAt: new Date(), punchOutAt: null,
  };
  const records = [openRecord];
  mock.method(Attendance, 'findOne', (filter) => first(records, filter));
  mock.method(Attendance, 'findOneAndUpdate', (filter, { $set }) => {
    const record = records.find((entry) => matches(entry, filter));
    if (!record) return first([], filter);
    Object.assign(record, $set);
    return first([record], { _id: record._id });
  });

  const out = (status, cookies) => request('/attendance/punch-out', status, { method: 'POST', cookies });
  await out(401);
  const admin = await login(200, adminEmail);
  await out(403, admin.cookies);
  const { cookies } = await login(200);
  assert.equal((await out(409, cookies)).json.message, 'Punch in before punching out');
  const oldRecord = { ...openRecord, _id: new Types.ObjectId().toString(), employeeId: employee._id, date: '2020-01-01' };
  records.push(oldRecord);
  await out(409, cookies);

  const record = {
    _id: new Types.ObjectId().toString(), employeeId: employee._id, date,
    punchInAt: new Date(Date.now() - 4_530_000), punchOutAt: null,
  };
  records.push(record);
  const { json } = await out(200, cookies);
  assert.equal(json.data.status, 'completed');
  assert.equal(json.data.workedMinutes, 75);
  assert.equal(json.data.punchOutAt, record.punchOutAt.toISOString());
  assert.equal(openRecord.punchOutAt, null);
  assert.equal(oldRecord.punchOutAt, null);
  assert.equal((await out(409, cookies)).json.message, 'You have already punched out today');
});

test('today attendance reports only the employee’s current IST-day record', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-06T18:35:00.000Z') });
  const employee = addEmployee();
  const other = addEmployee({ email: 'other@example.test' });
  addEmployee({ email: adminEmail, role: 'admin' });
  const date = '2026-12-07';
  const punchInAt = new Date(Date.now() - 150_000);
  const records = [
    { employeeId: other._id, date, punchInAt },
    { employeeId: employee._id, date: '2020-01-01', punchInAt },
  ];
  mock.method(Attendance, 'findOne', (filter) => first(records, filter));

  const path = '/attendance/today';
  await request(path, 401);
  const admin = await login(200, adminEmail);
  await request(path, 403, { cookies: admin.cookies });
  const { cookies } = await login(200);
  const beforePunch = await request(`${path}?employeeId=${other._id}`, 200, { cookies });
  assert.deepEqual(beforePunch.json.data, {
    date, status: 'not_punched_in', punchInAt: null, punchOutAt: null, workedMinutes: 0,
  });

  const record = { employeeId: employee._id, date, punchInAt, punchOutAt: null };
  records.push(record);
  const current = await request(path, 200, { cookies });
  assert.deepEqual(current.json.data, {
    date, status: 'punched_in', punchInAt: punchInAt.toISOString(), punchOutAt: null, workedMinutes: 2,
  });

  mock.timers.tick(90_000);
  record.punchOutAt = new Date();
  mock.timers.tick(100_000);
  const completed = await request(path, 200, { cookies });
  assert.deepEqual(completed.json.data, {
    date, status: 'completed', punchInAt: punchInAt.toISOString(),
    punchOutAt: record.punchOutAt.toISOString(), workedMinutes: 4,
  });
  record.punchOutSource = 'automatic';
  const automatic = await request(path, 200, { cookies });
  assert.equal(automatic.json.data.dayType, 'half_day');
  assert.equal(automatic.json.data.workedMinutes, null);
});

test('attendance history filters dates and keeps the last 30 days summary independent of the selected range', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date'], now: new Date('2028-02-28T18:45:00.000Z') });
  const employee = addEmployee();
  const other = addEmployee({ email: 'other@example.test' });
  const row = (date, hours, employeeId = employee._id) => {
    const punchInAt = new Date(`${date}T04:30:00.000Z`);
    return {
      _id: new Types.ObjectId().toString(), employeeId, date, punchInAt,
      punchOutAt: hours === null ? null : new Date(punchInAt.getTime() + hours * 3_600_000),
    };
  };
  const records = [
    row('2028-02-29', null), row('2028-02-28', 8, other._id),
    { ...row('2028-02-28', 14), punchOutSource: 'automatic' },
    row('2028-02-27', 4), row('2028-01-31', 8), row('2028-01-30', 2),
  ];
  const byFilter = ({ employeeId, date }) => records.filter((record) => (
    record.employeeId === employeeId && record.date >= date.$gte && record.date <= date.$lte
  ));
  mock.method(Attendance, 'find', (filter) => query(byFilter(filter)));

  const path = '/attendance/me';
  await request(path, 401);
  const { cookies } = await login(200);
  for (const params of ['from=2028-02-01', 'from=2028-02-30&to=2028-03-01',
    'from=2028-02-29&to=2028-02-01', 'limit=101', `employeeId=${other._id}`]) {
    await request(`${path}?${params}`, 400, { cookies });
  }
  const feb = (await request(path, 200, { cookies })).json;
  assert.deepEqual(feb.range, { from: '2028-02-01', to: '2028-02-29' });
  assert.deepEqual(feb.data.map(({ date, workedMinutes }) => ({ date, workedMinutes })),
    [{ date: '2028-02-29', workedMinutes: null }, { date: '2028-02-28', workedMinutes: null },
      { date: '2028-02-27', workedMinutes: 240 }]);
  assert.deepEqual(feb.summary, {
    from: '2028-01-31', to: '2028-02-29', presentDays: 4,
    averageHoursPerDay: 6, halfDays: 1, workFromHomeDays: null,
  });
  assert.equal(feb.data[1].dayType, 'half_day');
  const year = (await request(`${path}?from=2028-01-01&to=2028-12-31`, 200, { cookies })).json;
  assert.deepEqual(year.data.map(({ date }) => date), ['2028-02-29', '2028-02-28', '2028-02-27', '2028-01-31', '2028-01-30']);
  assert.equal(year.pagination, undefined);
  assert.deepEqual(year.summary, feb.summary);
});

test('admin attendance history is restricted to the selected employee and date range', async ({ mock }) => {
  const employee = addEmployee();
  const target = addEmployee({ email: 'former@example.test', status: 'disabled', fullName: 'Former Employee' });
  const admin = addEmployee({ email: adminEmail, role: 'admin' });
  const row = (employeeId, date) => ({
    _id: new Types.ObjectId().toString(), employeeId, date,
    punchInAt: new Date(`${date}T04:30:00Z`), punchOutAt: new Date(`${date}T12:30:00Z`),
  });
  const records = [row(target._id, '2026-12-07'), row(employee._id, '2026-12-07'), row(target._id, '2026-01-01')];
  const lookup = ({ employeeId, date }) => records.filter((record) => (
    record.employeeId === employeeId && record.date >= date.$gte && record.date <= date.$lte
  ));
  mock.method(Attendance, 'find', (filter) => query(lookup(filter)));

  const base = '/attendance/employees';
  const targetPath = `${base}/${target._id}`;
  await request(targetPath, 401);
  await request(targetPath, 403, { cookies: (await login(200)).cookies });
  const { cookies } = await login(200, adminEmail);
  await request(`${base}/invalid-id`, 400, { cookies });
  await request(`${base}/${new Types.ObjectId()}`, 404, { cookies });
  await request(`${base}/${admin._id}`, 404, { cookies });
  await request(`${targetPath}?from=2026-12-31&to=2026-12-01`, 400, { cookies });
  const month = (await request(`${targetPath}?from=2026-12-01&to=2026-12-31`, 200, { cookies })).json;
  assert.deepEqual(month.employee, { _id: target._id, fullName: target.fullName });
  assert.deepEqual(month.data.map(({ _id }) => _id), [records[0]._id]);
  assert.equal(month.data[0].workedMinutes, 480);
  const year = (await request(`${targetPath}?from=2026-01-01&to=2026-12-31`, 200, { cookies })).json;
  assert.deepEqual(year.data.map(({ _id }) => _id), [records[0]._id, records[2]._id]);
});

test('attendance correction submits only an owned record with valid changed times and one pending request', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-08T10:00:00.000Z') });
  const employee = addEmployee();
  const other = addEmployee({ email: 'other@example.test' });
  const record = {
    _id: new Types.ObjectId().toString(), employeeId: employee._id, date: '2026-12-07',
    punchInAt: new Date('2026-12-07T04:30:00.000Z'), punchOutAt: null,
  };
  mock.method(Attendance, 'findOne', (filter) => first([record], filter));
  mock.method(AttendanceCorrection, 'init', async () => {});
  const requests = [];
  mock.method(AttendanceCorrection, 'create', async (fields) => {
    if (requests.some(({ attendanceId }) => attendanceId === fields.attendanceId)) {
      throw Object.assign(new Error('Already pending'), { code: 11000, keyPattern: { attendanceId: 1 } });
    }
    const result = { _id: new Types.ObjectId().toString(), ...fields, status: 'pending', createdAt: new Date() };
    requests.push(result);
    return result;
  });

  const proposed = { punchOutAt: '2026-12-07T18:30:00+05:30', reason: 'Forgot to punch out' };
  const submit = (status, cookies, body = proposed, id = record._id) => request(`/attendance/${id}/corrections`, status, {
    method: 'POST', cookies, body,
  });
  await submit(401);
  await submit(404, (await login(200, other.email)).cookies);
  const { cookies } = await login(200);
  await submit(400, cookies, proposed, 'bad-id');
  await submit(400, cookies, { reason: proposed.reason });
  await submit(400, cookies, { ...proposed, reason: ' ' });
  await submit(400, cookies, { ...proposed, punchOutAt: '2026-12-08T00:00:00+05:30' });
  await submit(400, cookies, { ...proposed, punchOutAt: '2026-12-07T09:00:00+05:30' });
  await submit(400, cookies, { punchInAt: record.punchInAt.toISOString(), reason: proposed.reason });
  assert.equal(requests.length, 0);
  const { json } = await submit(201, cookies);
  assert.equal(json.data.attendanceId, record._id);
  assert.equal(json.data.status, 'pending');
  assert.equal(json.data.punchOutAt, '2026-12-07T13:00:00.000Z');
  assert.equal(record.punchOutAt, null);
  assert.equal(requests[0].employeeId, employee._id);
  assert.equal(requests[0].originalPunchOutAt, null);
  await submit(409, cookies);
  assert.equal(requests.length, 1);
});

test('attendance correction list shows only the employee’s own requests with status filtering', async ({ mock }) => {
  const employee = addEmployee();
  const other = addEmployee({ email: 'other@example.test' });
  addEmployee({ email: adminEmail, role: 'admin' });
  const makeCorrection = (employeeId, status) => ({
    _id: new Types.ObjectId().toString(), attendanceId: new Types.ObjectId().toString(), employeeId, status,
    date: '2026-12-07', reason: 'Missed punch out', createdAt: new Date('2026-12-08T04:00:00Z'),
    originalPunchInAt: new Date('2026-12-07T04:30:00Z'), originalPunchOutAt: null,
    punchInAt: null, punchOutAt: new Date('2026-12-07T12:30:00Z'),
  });
  const pending = makeCorrection(employee._id, 'pending');
  const approved = makeCorrection(employee._id, 'approved');
  const records = [pending, approved, makeCorrection(other._id, 'pending')];
  const byFilter = (filter) => records.filter((record) => matches(record, filter));
  mock.method(AttendanceCorrection, 'find', (filter) => query(byFilter(filter)));

  const path = '/attendance/corrections/me';
  await request(path, 401);
  await request(path, 403, { cookies: (await login(200, adminEmail)).cookies });
  const { cookies } = await login(200);
  await request(`${path}?status=unknown`, 400, { cookies });
  await request(`${path}?employeeId=${other._id}`, 400, { cookies });
  const filtered = (await request(`${path}?status=pending`, 200, { cookies })).json;
  assert.equal(filtered.data.length, 1);
  assert.equal(filtered.data[0]._id, pending._id);
  assert.equal(filtered.data[0].attendanceId, pending.attendanceId);
  assert.equal(filtered.data[0].originalPunchOutAt, null);
  assert.equal(filtered.data[0].punchOutAt, pending.punchOutAt.toISOString());
  assert.equal(filtered.data[0].employeeId, undefined);
  const all = (await request(path, 200, { cookies })).json;
  assert.deepEqual(all.data.map(({ _id }) => _id), [pending._id, approved._id]);
  const empty = (await request(`${path}?status=rejected`, 200, { cookies })).json;
  assert.deepEqual(empty.data, []);
});

test('admin correction queue defaults to pending and exposes only safe employee labels', async ({ mock }) => {
  const employee = addEmployee();
  addEmployee({ email: adminEmail, role: 'admin' });
  const pending = {
    _id: new Types.ObjectId().toString(), attendanceId: new Types.ObjectId().toString(),
    employeeId: employee._id, status: 'pending', date: '2026-12-07', reason: 'Missed Punch Out',
    originalPunchInAt: new Date('2026-12-07T04:30:00Z'), originalPunchOutAt: null,
    punchOutAt: new Date('2026-12-07T12:30:00Z'),
  };
  const approved = { ...pending, _id: new Types.ObjectId().toString(), status: 'approved' };
  const find = (filter) => [pending, approved].filter((record) => matches(record, filter));
  mock.method(AttendanceCorrection, 'find', (filter) => query(find(filter)));

  const path = '/attendance/corrections';
  await request(path, 401);
  await request(path, 403, { cookies: (await login(200)).cookies });
  const { cookies } = await login(200, adminEmail);
  await request(`${path}?status=unknown`, 400, { cookies });
  const { json } = await request(path, 200, { cookies });
  assert.equal(json.data.length, 1);
  assert.equal(json.data[0]._id, pending._id);
  assert.equal(json.data[0].reason, pending.reason);
  assert.equal(json.data[0].originalPunchOutAt, null);
  assert.equal(json.data[0].punchOutAt, pending.punchOutAt.toISOString());
  assert.deepEqual(json.data[0].employee, { _id: employee._id, fullName: employee.fullName });
  assert.equal((await request(`${path}?status=approved`, 200, { cookies })).json.data[0]._id, approved._id);
});

test('admin correction decision saves the audit and keeps changed attendance safe', async ({ mock }) => {
  const employee = addEmployee();
  const admin = addEmployee({ email: adminEmail, role: 'admin' });
  const punchInAt = new Date('2026-12-07T04:30:00Z');
  const requestedOut = new Date('2026-12-07T12:30:00Z');
  const makeAttendance = (date, actualOut = null) => ({
    _id: new Types.ObjectId().toString(), date, employeeId: employee._id, punchInAt, punchOutAt: actualOut,
  });
  const attendance = {
    ...makeAttendance('2026-12-07', new Date('2026-12-07T18:29:00Z')), punchOutSource: 'automatic',
  };
  const rejectedAttendance = makeAttendance('2026-12-08');
  const changedAttendance = makeAttendance('2026-12-09', new Date('2026-12-07T12:10:00Z'));
  const attendanceRecords = [attendance, rejectedAttendance, changedAttendance];
  const makeCorrection = ({ _id, employeeId, date }) => ({
    _id: new Types.ObjectId().toString(), attendanceId: _id, employeeId, date,
    status: 'pending', originalPunchInAt: punchInAt, originalPunchOutAt: null, punchOutAt: requestedOut,
  });
  let corrections = attendanceRecords.map(makeCorrection);
  const [approveId, rejectId, changedId] = corrections.map(({ _id }) => _id);
  const session = {};
  mock.method(mongoose.connection, 'transaction', async (work) => {
    const snapshot = corrections.map((entry) => ({ ...entry }));
    try { return await work(session); }
    catch (error) { corrections = snapshot; throw error; }
  });
  mock.method(AttendanceCorrection, 'findOneAndUpdate', (filter, { $set }, options) => {
    assert.equal(options.session, $set.status === 'approved' ? session : null);
    const record = corrections.find((entry) => matches(entry, filter));
    if (record) Object.assign(record, $set);
    return first(record ? [record] : [], filter._id ? { _id: filter._id } : filter);
  });
  mock.method(AttendanceCorrection, 'exists', (filter) => ({
    async session() { return corrections.some((record) => matches(record, filter)); },
  }));
  mock.method(Attendance, 'findOneAndUpdate', (filter, { $set, $unset }, options) => {
    assert.equal(options.session, session);
    const record = attendanceRecords.find((entry) => (
      entry._id === filter._id && entry.employeeId === filter.employeeId && entry.date === filter.date
      && entry.punchInAt.getTime() === filter.punchInAt.getTime()
      && filter.$or.some((condition) => matches(entry, condition))
    ));
    if (record) {
      Object.assign(record, $set);
      if ($unset) delete record.punchOutSource;
    }
    return first(record ? [record] : [], { _id: filter._id });
  });

  const decide = (id, status, cookies, body = { decision: 'approve', remark: 'Verified time' }) => request(
    `/attendance/corrections/${id}/decision`, status, { method: 'PATCH', body, cookies },
  );
  await decide(approveId, 401);
  await decide(approveId, 403, (await login(200)).cookies);
  const { cookies } = await login(200, adminEmail);
  await decide(approveId, 400, cookies, { decision: 'pending' });
  await decide(new Types.ObjectId(), 404, cookies);
  const approved = (await decide(approveId, 200, cookies)).json.data;
  assert.equal(approved.status, 'approved');
  assert.equal(approved.decidedBy, admin._id);
  assert.equal(approved.attendance.workedMinutes, 480);
  assert.equal(attendance.punchOutAt, requestedOut);
  assert.equal(attendance.punchOutSource, undefined);
  await decide(approveId, 409, cookies);

  const rejected = (await decide(rejectId, 200, cookies, { decision: 'reject', remark: 'Timing could not be verified' })).json.data;
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.remark, 'Timing could not be verified');
  assert.equal(rejectedAttendance.punchOutAt, null);
  await decide(changedId, 409, cookies);
  assert.equal(corrections.find(({ _id }) => _id === changedId).status, 'pending');
});

test('admin direct attendance correction updates the record and saves its audit entry together', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-08T04:00:00Z') });
  addEmployee();
  const admin = addEmployee({ email: adminEmail, role: 'admin' });
  const record = {
    _id: new Types.ObjectId().toString(), date: '2026-12-07',
    punchInAt: new Date('2026-12-07T04:30:00Z'), punchOutAt: new Date('2026-12-07T12:00:00Z'),
  };
  const previousPunchOutAt = record.punchOutAt;
  const audits = [];
  mock.method(Attendance, 'findById', (id) => first([record], { _id: id }));
  mock.method(Attendance, 'updateOne', async (filter, { $set, $push }) => {
    assert.deepEqual(filter, { _id: record._id, date: record.date, punchInAt: record.punchInAt, punchOutAt: record.punchOutAt });
    Object.assign(record, $set);
    audits.push($push.directCorrections);
    return { matchedCount: 1 };
  });

  const body = { punchOutAt: '2026-12-07T18:00:00+05:30', reason: 'Verified actual departure' };
  const correct = (status, cookies, payload = body, id = record._id, requestOrigin) => request(
    `/attendance/${id}`, status, { method: 'PATCH', body: payload, cookies, requestOrigin },
  );
  await correct(401);
  await correct(403, (await login(200)).cookies);
  const { cookies } = await login(200, adminEmail);
  await correct(403, cookies, body, record._id, 'https://unrelated.example');
  await correct(404, cookies, body, new Types.ObjectId());
  await correct(400, cookies, { ...body, reason: ' ' });
  await correct(400, cookies, { ...body, punchOutAt: '2026-12-07T09:00:00+05:30' });
  assert.equal(audits.length, 0);

  const { json } = await correct(200, cookies);
  assert.equal(json.data.status, 'completed');
  assert.equal(json.data.workedMinutes, 480);
  assert.equal(record.punchOutAt.toISOString(), '2026-12-07T12:30:00.000Z');
  assert.equal(audits[0].previousPunchOutAt, previousPunchOutAt);
  assert.equal(audits[0].punchOutAt, record.punchOutAt);
  assert.equal(audits[0].correctedBy, admin._id);
  assert.equal(audits[0].correctedAt.toISOString(), new Date().toISOString());
  assert.equal(audits[0].reason, body.reason);
  await correct(400, cookies);
  assert.equal(audits.length, 1);
});
