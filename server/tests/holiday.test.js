import { withTestActor } from "./helpers/auth.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import test, { beforeEach } from "node:test";
import express from "express";
import { Employee } from "../src/modules/employees/employee.model.js";
import { Holiday } from "../src/modules/holidays/holiday.model.js";
import { Leave } from "../src/modules/leave/leave.model.js";
import { parseHolidayInput, parseHolidayQuery, parseHolidayUpdate } from "../src/modules/holidays/holiday.validation.js";
import { createHoliday, getHolidays, listHolidays, updateHoliday, deleteHoliday } from "../src/modules/holidays/holiday.service.js";
import { holidayRouter } from "../src/modules/holidays/holiday.routes.js";
import { errorHandler } from "../src/middlewares/errorHandler.js";
import { countWorkingDays } from "../src/utils/workingDays.js";

const actorId = "100000000000000000000001";
const holidayId = "600000000000000000000001";
const input = { name: "  Example festival  ", date: "2026-12-25", officeClosed: true };

// Index creation is simulated here; live index enforcement needs an Atlas check.
beforeEach(t => { t.mock.method(Holiday, "init", async () => Holiday); });

function mockUniqueWrites(t) {
  const rows = [];
  const compare = new Intl.Collator('en', { sensitivity: 'accent' });
  const check = candidate => {
    if (rows.some(row => row._id !== candidate._id && row.date === candidate.date
      && compare.compare(row.name, candidate.name) === 0)) {
      throw Object.assign(new Error('private duplicate index details'), { code: 11000 });
    }
  };
  t.mock.method(Holiday, 'create', async data => {
    const row = { _id: String(rows.length + 1), ...data };
    check(row);
    rows.push(row);
    return row;
  });
  t.mock.method(Holiday, 'findByIdAndUpdate', (id, update) => ({ select: () => ({ lean: async () => {
    const row = rows.find(row => row._id === id);
    if (!row) return null;
    const candidate = { ...row, ...update.$set };
    check(candidate);
    Object.assign(row, candidate);
    return row;
  } }) }));
  return rows;
}

test('create translates duplicate constraints to 409 for case/space variants even with different metadata', async t => {
  mockAccount(t);
  const rows = mockUniqueWrites(t);
  await createHoliday({ actorId, input });
  for (const name of ['Example festival', '  EXAMPLE FESTIVAL  ', 'example festival', 'Example  festival', 'Example\t\nfestival']) {
    await assert.rejects(createHoliday({ actorId, input: { ...input, name, category: 'Office', officeClosed: false } }),
      error => error.statusCode === 409 && !error.message.includes('private'));
  }
  await createHoliday({ actorId, input: { ...input, name: 'Different occasion' } });
  await createHoliday({ actorId, input: { ...input, date: '2026-12-26' } });
  assert.equal(rows.length, 3);
});

test('patch rejects name/date collisions, preserves rows on conflict, and allows unchanged own identity', async t => {
  mockAccount(t);
  const rows = mockUniqueWrites(t);
  rows.push({ _id: holidayId, name: 'Example festival', date: input.date, officeClosed: true },
    { _id: '600000000000000000000002', name: 'Another occasion', date: input.date, officeClosed: false },
    { _id: '600000000000000000000003', name: 'EXAMPLE FESTIVAL', date: '2026-12-26', officeClosed: true });
  for (const [id, changes] of [
    [rows[1]._id, { name: '  EXAMPLE FESTIVAL  ' }],
    [rows[1]._id, { name: '  EXAMPLE  FESTIVAL  ' }],
    [rows[1]._id, { name: 'Example\t\nfestival' }],
    [rows[2]._id, { date: input.date }],
    [rows[1]._id, { name: 'example festival', date: input.date }],
  ]) {
    await assert.rejects(updateHoliday({ actorId, holidayId: id, input: changes }), error => error.statusCode === 409);
  }
  assert.equal(rows[1].name, 'Another occasion');
  assert.equal(rows[2].date, '2026-12-26');
  const unchanged = await updateHoliday({ actorId, holidayId, input: { name: '  EXAMPLE FESTIVAL  ', officeClosed: false } });
  assert.equal(unchanged.name, 'EXAMPLE FESTIVAL');
  assert.equal(unchanged.officeClosed, false);
});

test('create, patch and model normalize spaces, tabs and newlines consistently', async () => {
  for (const name of ['  Office  Holiday  ', 'Office\tHoliday', 'Office\n\nHoliday', 'Office\u00a0Holiday']) {
    assert.equal(parseHolidayInput({ ...input, name }).name, 'Office Holiday');
    assert.deepEqual(parseHolidayUpdate({ name }), { name: 'Office Holiday' });
    const document = new Holiday({ ...input, name });
    await document.validate();
    assert.equal(document.name, 'Office Holiday');
  }
  for (const name of [' \t\n ', 123, null, 'a'.repeat(201)]) {
    assert.throws(() => parseHolidayInput({ ...input, name }), error => error.statusCode === 400);
    assert.throws(() => parseHolidayUpdate({ name }), error => error.statusCode === 400);
  }
  const boundary = `${'a  '.repeat(100).trim()} b`;
  assert.equal(parseHolidayInput({ ...input, name: boundary.slice(0, -2) }).name.length, 199);
  assert.throws(() => parseHolidayUpdate({ name: boundary }), error => error.statusCode === 400);
  assert.deepEqual(parseHolidayUpdate({ officeClosed: false }), { officeClosed: false });
});

test('simulated simultaneous duplicate creates return one success and one conflict', async t => {
  mockAccount(t);
  const rows = mockUniqueWrites(t);
  const results = await Promise.allSettled([createHoliday({ actorId, input }), createHoliday({ actorId, input })]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.statusCode, 409);
  assert.equal(rows.length, 1);
});

test('writes wait for index readiness and fail closed when old duplicates prevent index creation', async t => {
  mockAccount(t);
  let indexesReady = false;
  t.mock.method(Holiday, 'init', async () => { await Promise.resolve(); indexesReady = true; });
  const writes = t.mock.method(Holiday, 'create', async data => {
    assert.equal(indexesReady, true);
    return { _id: holidayId, ...data };
  });
  const updates = t.mock.method(Holiday, 'findByIdAndUpdate', () => { throw new Error('Must not update'); });
  await createHoliday({ actorId, input });
  t.mock.method(Holiday, 'init', async () => { throw Object.assign(new Error('Private keys'), { code: 11000 }); });
  t.mock.method(Holiday, 'createIndexes', async () => { throw Object.assign(new Error('Private duplicate keys'), { code: 11000 }); });
  for (const operation of [
    () => createHoliday({ actorId, input }),
    () => updateHoliday({ actorId, holidayId, input: { officeClosed: false } }),
  ]) await assert.rejects(operation(), error => error.statusCode === 503
    && error.message === 'Holiday changes are temporarily unavailable. Please contact your administrator.');
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(updates.mock.callCount(), 0);
  const failure = new Error('Database unavailable');
  t.mock.method(Holiday, 'init', async () => { throw failure; });
  await assert.rejects(createHoliday({ actorId, input }), error => error === failure);
});

test('holiday writes recover after index cleanup without restarting the server', async t => {
  mockAccount(t);
  const duplicate = Object.assign(new Error('Private index details'), { code: 11000 });
  t.mock.method(Holiday, 'init', async () => { throw duplicate; });
  let cleaned = false;
  t.mock.method(Holiday, 'createIndexes', async () => { if (!cleaned) throw duplicate; });
  const writes = t.mock.method(Holiday, 'create', async data => ({ _id: holidayId, ...data }));
  mockMutations(t);
  await assert.rejects(createHoliday({ actorId, input }), error => error.statusCode === 503);
  assert.equal(writes.mock.callCount(), 0);
  cleaned = true; // Simulate an operator removing the pre-existing duplicates.
  assert.equal((await createHoliday({ actorId, input })).name, 'Example festival');
  assert.equal((await updateHoliday({ actorId, holidayId, input: { officeClosed: false } })).officeClosed, false);
  const failure = new Error('Index permission denied');
  t.mock.method(Holiday, 'createIndexes', async () => { throw failure; });
  await assert.rejects(createHoliday({ actorId, input }), error => error === failure);
});

test('duplicate POST/PATCH errors return safe HTTP 409 responses', async t => {
  mockAccount(t);
  const duplicate = Object.assign(new Error('Private keys and index details'), { code: 11000 });
  t.mock.method(Holiday, 'create', async () => { throw duplicate; });
  t.mock.method(Holiday, 'findByIdAndUpdate', () => ({ select: () => ({ lean: async () => { throw duplicate; } }) }));
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: actorId, role: 'admin' }; next(); });
  app.use('/api/holidays', holidayRouter);
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, 'listening');
  for (const [method, suffix] of [['POST', ''], ['PATCH', `/${holidayId}`]]) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/holidays${suffix}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { success: false, message: 'A holiday with this name already exists on this date' });
  }
  t.mock.method(Holiday, 'init', async () => { throw duplicate; });
  t.mock.method(Holiday, 'createIndexes', async () => { throw duplicate; });
  for (const [method, suffix] of [['POST', ''], ['PATCH', `/${holidayId}`]]) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/holidays${suffix}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { success: false,
      message: 'Holiday changes are temporarily unavailable. Please contact your administrator.' });
  }
});

function mockMutations(t) {
  const rows = [
    { _id: holidayId, name: "Example", date: input.date, category: "Festival", officeClosed: true, __v: 2 },
    { _id: "600000000000000000000002", name: "Second occasion", date: input.date, category: null, officeClosed: true },
  ];
  t.mock.method(Holiday, "findByIdAndUpdate", (id, update, options) => {
    assert.equal(options.returnDocument, "after");
    assert.equal(options.runValidators, true);
    assert.deepEqual(Object.keys(update), ["$set"]);
    return { select: (fields) => {
      assert.equal(fields, "name date category officeClosed");
      return { lean: async () => {
        const row = rows.find((holiday) => holiday._id === id);
        if (!row) return null;
        Object.assign(row, update.$set);
        return { ...row };
      } };
    } };
  });
  t.mock.method(Holiday, "findByIdAndDelete", (id) => ({ select: (fields) => {
    assert.equal(fields, "_id");
    return { lean: async () => {
      const index = rows.findIndex((holiday) => holiday._id === id);
      return index < 0 ? null : rows.splice(index, 1)[0];
    } };
  } }));
  return rows;
}

function mockAccount(t, actor = { role: "admin", status: "active" }) {
  return t.mock.method(Employee, "findById", (id) => {
    assert.equal(id, actorId);
    return { select: async () => actor };
  });
}

function mockList(t, rows = [], check = () => {}) {
  return t.mock.method(Holiday, "find", (filter) => {
    check(filter);
    return { select: (fields) => {
      assert.equal(fields, "name date category officeClosed");
      return { sort: (sort) => {
        assert.deepEqual(sort, { date: 1, _id: 1 });
        return { lean: async () => rows };
      } };
    } };
  });
}

test("holiday model stores real dates, requires a closure flag, and allows shared dates", async () => {
  const first = new Holiday(input);
  const second = new Holiday({ ...input, name: "Another festival", officeClosed: false });
  await first.validate();
  await second.validate();
  assert.equal(first.name, "Example festival");
  assert.equal(first.category, null);
  assert.equal(first.date, second.date);
  assert.deepEqual(Holiday.schema.indexes().map(([fields, options]) => ({ fields, unique: options.unique ?? false })),
    [{ fields: { date: 1, _id: 1 }, unique: false },
      { fields: { date: 1, name: 1 }, unique: true }]);
  const [, uniqueOptions] = Holiday.schema.indexes().find(([, options]) => options.unique);
  assert.deepEqual(uniqueOptions.collation, { locale: "en", strength: 2 });
  for (const fields of [{ date: "2026-02-30" }, { date: "2026-12-25T00:00:00Z" },
    { name: " " }, { officeClosed: undefined }, { date: null }]) {
    await assert.rejects(new Holiday({ ...input, ...fields }).validate());
  }
});

test("create validation trims fields and preserves explicit false and nullable category", () => {
  assert.deepEqual(parseHolidayInput(input), { ...input, name: "Example festival", category: null });
  assert.deepEqual(parseHolidayInput({ ...input, category: "  Festival  ", officeClosed: false }), {
    ...input, name: "Example festival", category: "Festival", officeClosed: false,
  });
  assert.equal(parseHolidayInput({ ...input, category: null }).category, null);
  assert.equal(parseHolidayInput({ ...input, date: "2028-02-29" }).date, "2028-02-29");
  assert.equal(parseHolidayInput({ ...input, name: "a".repeat(200), category: "b".repeat(100) }).name.length, 200);
});

test("create validation rejects malformed dates, coercion, privilege fields, and long text", () => {
  for (const value of [undefined, null, [], {},
    { ...input, name: " " }, { ...input, name: "a".repeat(201) },
    { ...input, date: "2026-02-29" }, { ...input, date: "25/12/2026" },
    { ...input, officeClosed: "false" }, { ...input, officeClosed: 1 },
    { name: "Example", date: "2026-12-25" },
    { ...input, category: " " }, { ...input, category: "a".repeat(101) },
    { ...input, category: {} }, { ...input, company: actorId },
    { ...input, _id: holidayId }, { ...input, __v: 1 }, { ...input, createdAt: "2026-01-01" },
  ]) {
    assert.throws(() => parseHolidayInput(value), (error) => error.statusCode === 400);
  }
});

test("list validation supports inclusive one-sided ranges and rejects injected query values", () => {
  assert.deepEqual(parseHolidayQuery(), {});
  assert.deepEqual(parseHolidayQuery({ from: "2026-01-01" }), { from: "2026-01-01" });
  assert.deepEqual(parseHolidayQuery({ to: "2026-12-31" }), { to: "2026-12-31" });
  assert.deepEqual(parseHolidayQuery({ from: input.date, to: input.date }), { from: input.date, to: input.date });
  for (const query of [null, [], { from: "2026-02-30" }, { to: "" },
    { from: "2026-12-31", to: "2026-01-01" }, { from: [input.date] },
    { to: { $ne: null } }, { employeeId: actorId }, { year: "2026" }]) {
    assert.throws(() => parseHolidayQuery(query), (error) => error.statusCode === 400);
  }
});

test("calendar source filters inclusively, keeps ordinary listings, and exposes only public fields", async (t) => {
  const row = { _id: holidayId, name: "Example", date: input.date, officeClosed: false, __v: 7, internal: "private" };
  const queries = [];
  mockList(t, [row], (filter) => queries.push(filter));
  const result = await listHolidays({ from: "2026-01-01", to: "2026-12-31" });
  assert.deepEqual(queries[0], { date: { $gte: "2026-01-01", $lte: "2026-12-31" } });
  assert.deepEqual(result, [{ _id: holidayId, name: "Example", date: input.date, category: null, officeClosed: false }]);
  await listHolidays({ from: input.date });
  await listHolidays({ to: input.date });
  await listHolidays();
  assert.deepEqual(queries.slice(1), [{ date: { $gte: input.date } }, { date: { $lte: input.date } }, {}]);
});

test("active employees and Admins can list holidays, including a valid empty list", async (t) => {
  let actor = { role: "employee", status: "active" };
  t.mock.method(Employee, "findById", () => ({ select: async () => actor }));
  mockList(t);
  assert.deepEqual(await getHolidays({ actorId }), []);
  actor = { role: "admin", status: "active" };
  assert.deepEqual(await getHolidays({ actorId }), []);
});

test("Admin creates a holiday using only validated fields and returns no internal metadata", async (t) => {
  mockAccount(t);
  const writes = t.mock.method(Holiday, "create", async (data) => {
    assert.deepEqual(data, { name: "Example festival", date: input.date, officeClosed: true, category: null });
    return { _id: holidayId, ...data, __v: 0, internal: "private" };
  });
  assert.deepEqual(await createHoliday({ actorId, input }), {
    _id: holidayId, name: "Example festival", date: input.date, officeClosed: true, category: null,
  });
  assert.equal(writes.mock.callCount(), 1);
});

test("different holiday names on one date are allowed and a closure is excluded only once", async (t) => {
  mockAccount(t);
  const rows = [];
  t.mock.method(Holiday, "create", async (data) => {
    const holiday = new Holiday(data);
    await holiday.validate();
    rows.push(holiday);
    return holiday;
  });
  await createHoliday({ actorId, input });
  await createHoliday({ actorId, input: { ...input, name: "Second occasion" } });
  await createHoliday({ actorId, input: { ...input, name: "Listed only", date: "2026-12-24", officeClosed: false } });
  assert.equal(rows.length, 3);
  assert.equal(countWorkingDays({
    startDate: "2026-12-24", endDate: "2026-12-28", workingDays: [1, 2, 3, 4, 5],
    officeClosedDates: rows.filter((row) => row.officeClosed).map((row) => row.date),
  }), 2);
});

test("invalid/missing/inactive accounts cannot read, and an employee cannot create", async (t) => {
  let actor;
  const account = t.mock.method(Employee, "findById", () => ({ select: async () => actor }));
  const find = t.mock.method(Holiday, "find", () => { throw new Error("Must not read"); });
  const create = t.mock.method(Holiday, "create", () => { throw new Error("Must not write"); });
  await assert.rejects(getHolidays({ actorId: "invalid" }), (error) => error.statusCode === 400);
  await assert.rejects(createHoliday({ actorId: "invalid", input }), (error) => error.statusCode === 400);
  assert.equal(account.mock.callCount(), 0);
  for (const [value, status] of [
    [null, 404], [{ role: "employee", status: "pending" }, 403],
    [{ role: "admin", status: "disabled" }, 403], [{ role: "admin", status: "rejected" }, 403],
    [{ role: "manager", status: "active" }, 403],
  ]) {
    actor = value;
    await assert.rejects(getHolidays({ actorId }), (error) => error.statusCode === status);
    await assert.rejects(createHoliday({ actorId, input }), (error) => error.statusCode === status);
  }
  actor = { role: "employee", status: "active" };
  await assert.rejects(createHoliday({ actorId, input }), (error) => error.statusCode === 403);
  assert.equal(find.mock.callCount(), 0);
  assert.equal(create.mock.callCount(), 0);
});

test("invalid holiday input and filters never reach holiday queries", async (t) => {
  mockAccount(t);
  const find = t.mock.method(Holiday, "find", () => { throw new Error("Must not query"); });
  const create = t.mock.method(Holiday, "create", () => { throw new Error("Must not write"); });
  await assert.rejects(getHolidays({ actorId, query: { from: "bad" } }), (error) => error.statusCode === 400);
  await assert.rejects(createHoliday({ actorId, input: { ...input, officeClosed: "true" } }), (error) => error.statusCode === 400);
  assert.equal(find.mock.callCount(), 0);
  assert.equal(create.mock.callCount(), 0);
});

test("database failures propagate instead of successful empty lists or writes", async (t) => {
  mockAccount(t);
  const failure = new Error("Private database failure");
  t.mock.method(Holiday, "find", () => { throw failure; });
  t.mock.method(Holiday, "create", async () => { throw failure; });
  await assert.rejects(getHolidays({ actorId }), (error) => error === failure);
  await assert.rejects(createHoliday({ actorId, input }), (error) => error === failure);
  t.mock.method(Employee, "findById", () => ({ select: async () => { throw failure; } }));
  await assert.rejects(getHolidays({ actorId }), (error) => error === failure);
});

test("GET/POST holiday HTTP routes enforce permissions, validation, and response envelopes", async (t) => {
  let actor = { id: actorId, role: "admin" };
  let storedAccount = { role: "admin", status: "active" };
  const rows = [];
  t.mock.method(Employee, "findById", () => ({ select: async () => storedAccount }));
  mockList(t, rows);
  t.mock.method(Holiday, "create", async (data) => {
    const row = { _id: holidayId, ...data, __v: 1 };
    rows.push(row);
    return row;
  });
  const app = express();
  app.use(express.json());
  // Test-only identity. The main app must use A's real authentication.
  app.use(withTestActor(() => actor));
  app.use("/api/holidays", holidayRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/api/holidays`;
  const post = (body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const empty = await fetch(url);
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { success: true, message: "Holidays retrieved", data: [] });
  const created = await post(input);
  assert.equal(created.status, 201);
  const body = await created.json();
  assert.equal(body.success, true);
  assert.equal(body.message, "Holiday created");
  assert.equal(body.data.category, null);
  assert.equal(body.data.officeClosed, true);
  assert.equal(Object.hasOwn(body.data, "__v"), false);
  const listed = await fetch(`${url}?from=2026-01-01&to=2026-12-31`);
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).data, [body.data]);
  for (const query of ["from=invalid", "from=2026-01-01&from=2026-02-01", "employeeId=invalid"]) {
    const invalid = await fetch(`${url}?${query}`);
    assert.equal(invalid.status, 400);
    await invalid.arrayBuffer();
  }
  const badBody = await post({ ...input, officeClosed: "false" });
  assert.equal(badBody.status, 400);
  await badBody.arrayBuffer();

  actor = { id: actorId, role: "employee" };
  storedAccount = { role: "employee", status: "active" };
  const employeeList = await fetch(url);
  assert.equal(employeeList.status, 200);
  await employeeList.arrayBuffer();
  const denied = await post(input);
  assert.equal(denied.status, 403);
  await denied.arrayBuffer();
  actor = { id: actorId, role: "admin" };
  const staleRole = await post(input);
  assert.equal(staleRole.status, 403);
  await staleRole.arrayBuffer();
  storedAccount = { role: "admin", status: "disabled" };
  const disabled = await fetch(url);
  assert.equal(disabled.status, 403);
  await disabled.arrayBuffer();
  actor = { id: actorId, role: "manager" };
  const unsupported = await fetch(url);
  assert.equal(unsupported.status, 403);
  await unsupported.arrayBuffer();
  actor = undefined;
  for (const response of [await fetch(url), await post(input)]) {
    assert.equal(response.status, 401);
    await response.arrayBuffer();
  }
  actor = { id: actorId, role: "admin" };
  storedAccount = { role: "admin", status: "active" };
  t.mock.method(Holiday, "create", async () => { throw new Error("Private database failure"); });
  const failed = await post(input);
  assert.equal(failed.status, 500);
  assert.ok(!JSON.stringify(await failed.json()).includes("Private database failure"));
  assert.equal(rows.length, 1);
});


test("holiday patches accept partial changes without defaulting omitted fields", () => {
  assert.deepEqual(parseHolidayUpdate({ name: "  Renamed  " }), { name: "Renamed" });
  assert.deepEqual(parseHolidayUpdate({ officeClosed: false }), { officeClosed: false });
  assert.deepEqual(parseHolidayUpdate({ category: null }), { category: null });
  assert.deepEqual(parseHolidayUpdate({ date: "2028-02-29" }), { date: "2028-02-29" });
  for (const value of [undefined, null, [], {}, { category: undefined },
    { name: " " }, { name: "a".repeat(201) }, { category: " " }, { category: "a".repeat(101) },
    { date: "2026-02-30" }, { date: null }, { officeClosed: "false" }, { officeClosed: null },
    { _id: holidayId }, { __v: 0 }, { company: actorId }, { $set: { name: "Injected" } }]) {
    assert.throws(() => parseHolidayUpdate(value), (error) => error.statusCode === 400);
  }
});

test("Admin patches only supplied fields, can clear category, and receives safe data", async (t) => {
  mockAccount(t);
  const rows = mockMutations(t);
  const result = await updateHoliday({ actorId, holidayId, input: { name: "  Renamed  ", officeClosed: false } });
  assert.deepEqual(result, { _id: holidayId, name: "Renamed", date: input.date, category: "Festival", officeClosed: false });
  assert.equal(rows[0].category, "Festival");
  assert.equal(rows[1].name, "Second occasion");
  const cleared = await updateHoliday({ actorId, holidayId, input: { category: null, date: "2026-12-24" } });
  assert.equal(cleared.category, null);
  assert.equal(cleared.date, "2026-12-24");
  assert.equal(rows[1].date, input.date);
});

test("Admin deletes one occasion, retains another on the same date, and repeat delete is 404", async (t) => {
  mockAccount(t);
  const rows = mockMutations(t);
  mockList(t, rows);
  assert.deepEqual(await deleteHoliday({ actorId, holidayId }), { _id: holidayId });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, "Second occasion");
  assert.equal((await listHolidays())[0].officeClosed, true);
  await assert.rejects(deleteHoliday({ actorId, holidayId }), (error) => error.statusCode === 404);
  await assert.rejects(updateHoliday({ actorId, holidayId, input: { name: "Missing" } }), (error) => error.statusCode === 404);
});

test("past holiday edits/deletion are allowed without consulting or rewriting Leave", async (t) => {
  mockAccount(t);
  t.mock.method(Leave, "exists", () => { throw new Error("Leave requests must not block calendar changes"); });
  t.mock.method(Leave, "find", () => { throw new Error("Do not recalculate Leave here"); });
  t.mock.method(Leave, "findOneAndUpdate", () => { throw new Error("Do not rewrite Leave here"); });
  const rows = mockMutations(t);
  const result = await updateHoliday({ actorId, holidayId, input: { date: "2020-01-01", officeClosed: false } });
  assert.equal(result.date, "2020-01-01");
  assert.equal(result.officeClosed, false);
  await deleteHoliday({ actorId, holidayId });
  assert.equal(rows.length, 1);
});

test("patch/delete reject invalid IDs and invalid patches before holiday mutations", async (t) => {
  mockAccount(t);
  const update = t.mock.method(Holiday, "findByIdAndUpdate", () => { throw new Error("Must not update"); });
  const remove = t.mock.method(Holiday, "findByIdAndDelete", () => { throw new Error("Must not delete"); });
  await assert.rejects(updateHoliday({ actorId, holidayId: "bad", input: { name: "Example" } }), (error) => error.statusCode === 400);
  await assert.rejects(deleteHoliday({ actorId, holidayId: "bad" }), (error) => error.statusCode === 400);
  await assert.rejects(updateHoliday({ actorId, holidayId, input: {} }), (error) => error.statusCode === 400);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(remove.mock.callCount(), 0);
});

test("employees and missing/inactive accounts cannot edit or delete holidays", async (t) => {
  let actor;
  const account = t.mock.method(Employee, "findById", () => ({ select: async () => actor }));
  const update = t.mock.method(Holiday, "findByIdAndUpdate", () => { throw new Error("Must not update"); });
  const remove = t.mock.method(Holiday, "findByIdAndDelete", () => { throw new Error("Must not delete"); });
  await assert.rejects(deleteHoliday({ actorId: "bad", holidayId }), (error) => error.statusCode === 400);
  assert.equal(account.mock.callCount(), 0);
  for (const [record, status] of [[null, 404], [{ role: "employee", status: "active" }, 403],
    [{ role: "admin", status: "disabled" }, 403], [{ role: "admin", status: "pending" }, 403],
    [{ role: "admin", status: "rejected" }, 403]]) {
    actor = record;
    await assert.rejects(updateHoliday({ actorId, holidayId, input: { name: "Change" } }), (error) => error.statusCode === status);
    await assert.rejects(deleteHoliday({ actorId, holidayId }), (error) => error.statusCode === status);
  }
  assert.equal(update.mock.callCount(), 0);
  assert.equal(remove.mock.callCount(), 0);
});

test("patch/delete database failures propagate without fabricated success", async (t) => {
  mockAccount(t);
  const failure = new Error("Private mutation failure");
  t.mock.method(Holiday, "findByIdAndUpdate", () => ({ select: () => ({ lean: async () => { throw failure; } }) }));
  t.mock.method(Holiday, "findByIdAndDelete", () => ({ select: () => ({ lean: async () => { throw failure; } }) }));
  await assert.rejects(updateHoliday({ actorId, holidayId, input: { name: "New" } }), (error) => error === failure);
  await assert.rejects(deleteHoliday({ actorId, holidayId }), (error) => error === failure);
});

test("PATCH/DELETE routes enforce Admin permissions, validation, and lifecycle responses", async (t) => {
  let actor = { id: actorId, role: "admin" };
  let stored = { role: "admin", status: "active" };
  t.mock.method(Employee, "findById", () => ({ select: async () => stored }));
  const rows = mockMutations(t);
  mockList(t, rows);
  const app = express();
  app.use(express.json());
  app.use(withTestActor(() => actor));
  app.use("/api/holidays", holidayRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/api/holidays`;
  const request = (method, id = holidayId, body) => fetch(`${base}/${id}`, {
    method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const changed = await request("PATCH", holidayId, { officeClosed: false, name: "Changed" });
  assert.equal(changed.status, 200);
  const changedBody = await changed.json();
  assert.equal(changedBody.message, "Holiday updated");
  assert.equal(changedBody.data.officeClosed, false);
  assert.equal(changedBody.data.category, "Festival");
  assert.equal(Object.hasOwn(changedBody.data, "__v"), false);
  for (const body of [{}, { officeClosed: "false" }, { _id: holidayId }, { date: "bad" }]) {
    const invalid = await request("PATCH", holidayId, body);
    assert.equal(invalid.status, 400);
    await invalid.arrayBuffer();
  }
  for (const method of ["PATCH", "DELETE"]) {
    const invalidId = await request(method, "invalid", method === "PATCH" ? { name: "Change" } : undefined);
    assert.equal(invalidId.status, 400);
    await invalidId.arrayBuffer();
    const missing = await request(method, "600000000000000000000099", method === "PATCH" ? { name: "Change" } : undefined);
    assert.equal(missing.status, 404);
    await missing.arrayBuffer();
  }
  actor = { id: actorId, role: "employee" };
  for (const method of ["PATCH", "DELETE"]) {
    const denied = await request(method, holidayId, { name: "Change" });
    assert.equal(denied.status, 403);
    await denied.arrayBuffer();
  }
  actor = undefined;
  for (const method of ["PATCH", "DELETE"]) {
    const anonymous = await request(method, holidayId, { name: "Change" });
    assert.equal(anonymous.status, 401);
    await anonymous.arrayBuffer();
  }
  actor = { id: actorId, role: "admin" };
  for (const account of [{ role: "employee", status: "active" }, { role: "admin", status: "disabled" }]) {
    stored = account;
    for (const method of ["PATCH", "DELETE"]) {
      const denied = await request(method, holidayId, { name: "Change" });
      assert.equal(denied.status, 403);
      await denied.arrayBuffer();
    }
  }
  stored = { role: "admin", status: "active" };
  const deleted = await request("DELETE");
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { success: true, message: "Holiday deleted", data: { _id: holidayId } });
  const listing = await fetch(base);
  assert.equal((await listing.json()).data.length, 1);
  const repeated = await request("DELETE");
  assert.equal(repeated.status, 404);
  await repeated.arrayBuffer();
  t.mock.method(Holiday, "findByIdAndDelete", () => { throw new Error("Private mutation failure"); });
  const failed = await request("DELETE");
  assert.equal(failed.status, 500);
  assert.ok(!JSON.stringify(await failed.json()).includes("Private mutation failure"));
});
