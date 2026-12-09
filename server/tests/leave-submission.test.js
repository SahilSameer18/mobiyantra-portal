import { withTestActor } from "./helpers/auth.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import mongoose from "mongoose";
import { Employee } from "../src/modules/employees/employee.model.js";
import { Leave } from "../src/modules/leave/leave.model.js";
import { createLeaveRequest } from "../src/modules/leave/leave.service.js";
import { parseLeaveRequest } from "../src/modules/leave/leave.validation.js";
import { leaveRouter } from "../src/modules/leave/leave.routes.js";
import { errorHandler } from "../src/middlewares/errorHandler.js";
import { getTodayIST } from "../src/utils/dates.js";

const employeeId = "100000000000000000000001";
const departmentId = "300000000000000000000001";

// Pick a future Monday so the suite does not depend on today's weekday/year.
const monday = new Date(`${getTodayIST()}T00:00:00.000Z`);
monday.setUTCDate(monday.getUTCDate() + 14);
while (monday.getUTCDay() !== 1) monday.setUTCDate(monday.getUTCDate() + 1);
const dateAt = (offset) => {
  const date = new Date(monday);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
};
const input = { type: "paid", startDate: dateAt(0), endDate: dateAt(4), reason: "  Personal commitment  " };

function setup(t, options = {}) {
  const state = { transactions: 0, created: [], lockWrites: 0 };
  const session = {};

  // Mock query chains, while checking that every transactional read uses its session.
  const query = (result) => {
    const promise = Promise.resolve(result);
    promise.select = () => promise;
    promise.session = (value) => { assert.equal(value, session); return promise; };
    return promise;
  };
  const previousDepartment = mongoose.models.Department;
  const previousHoliday = mongoose.models.Holiday;
  mongoose.models.Department = {
    findById: (id) => {
      assert.equal(id, departmentId);
      return query(options.departmentMissing ? null : { workingDays: options.workingDays ?? [1, 2, 3, 4, 5] });
    },
  };
  mongoose.models.Holiday = {
    find: (filter) => {
      assert.equal(filter.officeClosed, true);
      assert.deepEqual(filter.date, { $gte: input.startDate, $lte: options.endDate ?? input.endDate });
      return query(options.holidays ?? []);
    },
  };
  t.after(() => {
    if (previousDepartment) mongoose.models.Department = previousDepartment;
    else delete mongoose.models.Department;
    if (previousHoliday) mongoose.models.Holiday = previousHoliday;
    else delete mongoose.models.Holiday;
  });

  t.mock.method(mongoose.connection, "transaction", async (callback) => {
    state.transactions += 1;
    return callback(session);
  });
  t.mock.method(Employee, "findOneAndUpdate", (filter, update, queryOptions) => {
    assert.deepEqual(filter, { _id: employeeId });
    assert.deepEqual(update, { $inc: { __v: 1 } });
    assert.equal(queryOptions.session, session);
    assert.equal(queryOptions.returnDocument, "after");
    state.lockWrites += 1;
    const employee = Object.hasOwn(options, "employee") ? options.employee : {
      department: departmentId, joinDate: "2020-01-01", status: "active", role: "employee",
    };
    return query(employee);
  });
  t.mock.method(Leave, "exists", (filter) => {
    assert.deepEqual(filter, {
      employeeId,
      status: { $in: ["pending", "approved"] },
      startDate: { $lte: options.endDate ?? input.endDate },
      endDate: { $gte: input.startDate },
    });
    return query(options.overlap ? { _id: "500000000000000000000001" } : null);
  });
  t.mock.method(Leave, "find", (filter) => {
    assert.deepEqual(filter, { employeeId, type: "paid", status: "approved" });
    assert.notEqual(options.expectNoBalanceRead, true);
    return query(options.paidUsage ?? []);
  });
  t.mock.method(Leave, "create", async (records, options) => {
    assert.equal(options.session, session);
    state.created.push(...records);
    const leave = new Leave(records[0]);
    leave.__v = 7;
    await leave.validate();
    return [leave];
  });
  return state;
}

test("input validation rejects privilege fields, unsupported types, missing reasons, and bad dates", () => {
  for (const invalid of [undefined, null, {}, { ...input, employeeId }, { ...input, status: "approved" },
    { ...input, days: 1 }, { ...input, calendarSnapshot: {} }, { ...input, attachment: "https://example.test/file" },
    { ...input, type: "wfh" }, { ...input, reason: "  " },
    { ...input, startDate: "2026-02-30" },
    { ...input, startDate: getTodayIST() },
    { ...input, endDate: input.startDate, startDate: input.endDate }]) {
    assert.throws(() => parseLeaveRequest(invalid), (error) => error.statusCode === 400);
  }
  assert.equal(parseLeaveRequest(input).reason, "Personal commitment");
});

test("reason accepts 1000 trimmed characters and rejects 1001", () => {
  assert.equal(parseLeaveRequest({ ...input, reason: `  ${"a".repeat(1000)}  ` }).reason.length, 1000);
  assert.throws(() => parseLeaveRequest({ ...input, reason: "a".repeat(1001) }),
    (error) => error.statusCode === 400 && error.errors.some(({ field }) => field === "reason"));
});

test("submission counts Monday/Friday, excludes closures, and creates pending without deductions", async (t) => {
  const state = setup(t, { holidays: [{ date: dateAt(2) }] });
  const leave = await createLeaveRequest({ employeeId, input });
  assert.equal(leave.days, 4);
  assert.equal(leave.reason, "Personal commitment");
  assert.equal(leave.status, "pending");
  assert.equal(leave.employeeId.toString(), employeeId);
  assert.equal(state.created.length, 1);
  assert.deepEqual(state.created[0].calendarSnapshot.workingDays, [1, 2, 3, 4, 5]);
  assert.deepEqual(state.created[0].calendarSnapshot.officeClosedDates, [dateAt(2)]);
  assert.equal(state.created[0].calendarSnapshot.departmentId, departmentId);
  assert.ok(state.created[0].calendarSnapshot.capturedAt instanceof Date);
  assert.equal(Object.hasOwn(leave, "calendarSnapshot"), false);
  assert.equal(state.lockWrites, 1);
  assert.equal(leave.decidedBy, null);
  assert.equal(Object.hasOwn(leave, "__v"), false);
  assert.deepEqual(Object.keys(leave).sort(), [
    "_id", "employeeId", "type", "startDate", "endDate", "reason", "attachment", "days", "status",
    "decidedBy", "decidedAt", "remark", "createdAt", "updatedAt",
  ].sort());
});

test("non-IT Saturday counts and Permission Leave does not read paid balance", async (t) => {
  const state = setup(t, { workingDays: [1, 2, 3, 4, 5, 6], endDate: dateAt(5), expectNoBalanceRead: true });
  const leave = await createLeaveRequest({ employeeId, input: { ...input, type: "permission", endDate: dateAt(5) } });
  assert.equal(leave.days, 6);
  assert.equal(state.created.length, 1);
});

test("overlap check covers both types and prevents creating a second request", async (t) => {
  const state = setup(t, { overlap: true });
  await assert.rejects(createLeaveRequest({ employeeId, input: { ...input, type: "permission" } }),
    (error) => error.statusCode === 409 && error.message.includes("overlap"));
  assert.equal(state.created.length, 0);
});

test("all-closed ranges cannot create a zero-day request", async (t) => {
  const state = setup(t, { holidays: [0, 1, 2, 3, 4].map((offset) => ({ date: dateAt(offset) })) });
  await assert.rejects(createLeaveRequest({ employeeId, input }), (error) => error.statusCode === 400);
  assert.equal(state.created.length, 0);
});

test("insufficient paid balance prevents creation", async (t) => {
  const state = setup(t, { employee: {
    department: departmentId, joinDate: getTodayIST(), status: "active", role: "employee",
  } });
  await assert.rejects(createLeaveRequest({ employeeId, input }),
    (error) => error.statusCode === 409 && error.message === "Insufficient paid-leave balance");
  assert.equal(state.created.length, 0);
});

test("missing calendar models fail closed before starting a transaction", async (t) => {
  const state = setup(t);
  delete mongoose.models.Holiday;
  await assert.rejects(createLeaveRequest({ employeeId, input }), (error) => error.statusCode === 503);
  assert.equal(state.transactions, 0);
});

test("inactive, missing employee, and missing department fail without a leave record", async (t) => {
  for (const [options, statusCode] of [
    [{ employee: null }, 404],
    [{ employee: { status: "disabled", role: "employee" } }, 403],
    [{ departmentMissing: true }, 409],
  ]) {
    await t.test(`rejects ${statusCode}`, async (child) => {
      const state = setup(child, options);
      await assert.rejects(createLeaveRequest({ employeeId, input }), (error) => error.statusCode === statusCode);
      assert.equal(state.created.length, 0);
    });
  }
});

test("POST route creates own pending request and rejects bad input or missing identity", async (t) => {
  setup(t);
  let actor = { id: employeeId, role: "employee" };
  const app = express();
  app.use(express.json());
  app.use(withTestActor(() => actor));
  app.use("/api/leave", leaveRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/api/leave/requests`;
  const post = (body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  const response = await post(input);
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.data.employeeId, employeeId);
  assert.equal(body.data.status, "pending");
  assert.equal(body.data.days, 5);
  assert.equal(Object.hasOwn(body.data, "__v"), false);

  const forged = await post({ ...input, employeeId: "100000000000000000000002" });
  assert.equal(forged.status, 400);
  await forged.arrayBuffer();
  actor = undefined;
  const anonymous = await post(input);
  assert.equal(anonymous.status, 401);
  await anonymous.arrayBuffer();

  actor = { id: employeeId, role: "admin" };
  const admin = await post(input);
  assert.equal(admin.status, 403);
  await admin.arrayBuffer();
});
