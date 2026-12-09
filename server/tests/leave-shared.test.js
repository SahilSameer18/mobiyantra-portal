import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import { Employee } from "../src/modules/employees/employee.model.js";
import { Leave } from "../src/modules/leave/leave.model.js";
import { createCalendarSnapshot, countLeaveDaysInRange, assertUnchangedLeaveDates, calculateMonthlyUsage } from "../src/modules/leave/leave.calculations.js";
import { getLeaveSummary, listEmployeeLeaveRequests, decideLeaveRequest, getMyMonthlyUsage } from "../src/modules/leave/leave.service.js";
import { parseSharedLeaveHistory } from "../src/modules/leave/leave.validation.js";

const employeeId = "100000000000000000000001";
const adminId = "100000000000000000000002";
const otherId = "100000000000000000000003";
const departmentId = "300000000000000000000001";
const requestId = "500000000000000000000001";
const workingDays = [1, 2, 3, 4, 5];
const range = { from: "2027-02-01", to: "2027-02-28" };
const request = (overrides = {}) => {
  const leave = { _id: requestId, employeeId, type: "paid", status: "approved",
    startDate: "2027-01-29", endDate: "2027-02-02", days: 3, ...overrides };
  return { ...leave, calendarSnapshot: createCalendarSnapshot({ departmentId, workingDays,
    officeClosedDates: [], startDate: leave.startDate, endDate: leave.endDate }) };
};
const query = (value) => {
  const result = Promise.resolve(value);
  result.select = () => result;
  result.lean = () => result;
  result.session = () => result;
  return result;
};

test("snapshots normalize duplicate source closures and stay private in the model", async () => {
  const leave = request();
  const snapshot = createCalendarSnapshot({ departmentId, workingDays: [5, 4, 3, 2, 1, 1],
    officeClosedDates: ["2027-02-01", "2027-02-01", "2028-01-01"], ...leave });
  assert.deepEqual(snapshot.workingDays, workingDays);
  assert.deepEqual(snapshot.officeClosedDates, ["2027-02-01"]);
  const model = new Leave({ ...leave, reason: "Fictional test" });
  await model.validate();
  assert.equal(Leave.schema.path("calendarSnapshot").options.select, false);
  assert.equal(model.calendarSnapshot._id, undefined);
});

test("range allocation preserves frozen history, clips weekends and crosses leap/year boundaries", () => {
  assert.equal(countLeaveDaysInRange({ leave: request(), ...range }), 2);
  assert.equal(countLeaveDaysInRange({ leave: request(), from: "2027-01-30", to: "2027-01-31" }), 0);
  const leap = request({ startDate: "2028-02-28", endDate: "2028-03-01", days: 3 });
  assert.equal(countLeaveDaysInRange({ leave: leap, from: "2028-02-29", to: "2028-02-29" }), 1);
  const year = request({ startDate: "2026-12-31", endDate: "2027-01-04", days: 3 });
  const result = calculateMonthlyUsage({ year: 2027, requests: [year], workingDays: [7], officeClosedDates: ["2027-01-04"] });
  assert.equal(result.months[0].paidApprovedDays, 2);
  assert.equal(result.totalPaidApprovedDays, 2);
});

test("legacy whole totals are usable but partial legacy allocation fails explicitly", () => {
  const leave = { ...request(), calendarSnapshot: null };
  assert.equal(countLeaveDaysInRange({ leave, from: "2027-01-01", to: "2027-02-28" }), 3);
  assert.throws(() => countLeaveDaysInRange({ leave, ...range }), error => error.statusCode === 409);
});

test("corrupt snapshots or stored totals never become plausible range totals", () => {
  for (const change of [
    { days: 9 }, { days: 0 }, { startDate: "2027-02-30" },
    { calendarSnapshot: {} },
    { calendarSnapshot: { ...request().calendarSnapshot, version: 2 } },
    { calendarSnapshot: { ...request().calendarSnapshot, workingDays: [1, 1] } },
    { calendarSnapshot: { ...request().calendarSnapshot, officeClosedDates: ["2028-01-01"] } },
  ]) {
    assert.throws(() => countLeaveDaysInRange({ leave: { ...request(), ...change }, ...range }), error => error.statusCode === 409);
  }
});

test("approval compares effective date sets, including equal totals with different dates", () => {
  const leave = request();
  assert.doesNotThrow(() => assertUnchangedLeaveDates(leave, { workingDays, officeClosedDates: ["2027-01-30", "2028-01-01"] }));
  assert.throws(() => assertUnchangedLeaveDates(leave, { workingDays, officeClosedDates: ["2027-02-01"] }), error => error.statusCode === 409);
  const saved = { ...leave, days: 2, calendarSnapshot: { ...leave.calendarSnapshot, officeClosedDates: ["2027-02-01"] } };
  assert.throws(() => assertUnchangedLeaveDates(saved, { workingDays, officeClosedDates: ["2027-02-02"] }), error => error.statusCode === 409);
  const single = request({ startDate: "2027-02-01", endDate: "2027-02-01", days: 1 });
  assert.doesNotThrow(() => assertUnchangedLeaveDates(single, { workingDays: [1], officeClosedDates: [] }));
  assert.throws(() => assertUnchangedLeaveDates(single, { workingDays: [2], officeClosedDates: [] }), error => error.statusCode === 409);
});

function mockAccounts(t, accounts = {}) {
  const values = {
    [employeeId]: { role: "employee", status: "active" },
    [adminId]: { role: "admin", status: "active" }, ...accounts,
  };
  t.mock.method(Employee, "findById", id => query(values[String(id)] ?? null));
}

test("summary counts overlapping requests once and only approved days within the range", async t => {
  mockAccounts(t);
  t.mock.method(Leave, "find", filter => {
    assert.equal(String(filter.employeeId), employeeId);
    assert.deepEqual(filter.startDate, { $lte: range.to });
    assert.deepEqual(filter.endDate, { $gte: range.from });
    return query([request(), request({ type: "permission" }),
      ...["pending", "rejected", "cancelled"].map(status => request({ status }))]);
  });
  assert.deepEqual(await getLeaveSummary({ actorId: employeeId, employeeId, ...range }), {
    ...range, totalRequests: 5, approved: 2, pending: 1, rejected: 1, cancelled: 1,
    paidApprovedDays: 2, permissionApprovedDays: 2,
  });
});

test("authorized missing data is zero; database failure is propagated", async t => {
  mockAccounts(t);
  t.mock.method(Leave, "find", () => query([]));
  const result = await getLeaveSummary({ actorId: employeeId, employeeId, ...range });
  assert.equal(result.totalRequests, 0);
  assert.equal(result.paidApprovedDays, 0);
  t.mock.method(Leave, "find", () => { throw new Error("Source unavailable"); });
  await assert.rejects(getLeaveSummary({ actorId: employeeId, employeeId, ...range }), /Source unavailable/);
});

test("both services enforce actor/target access and active account state", async t => {
  mockAccounts(t, { [otherId]: { role: "employee", status: "disabled" } });
  t.mock.method(Leave, "find", () => query([]));
  t.mock.method(Leave, "aggregate", async () => [{ items: [], statusCounts: [] }]);
  for (const service of [getLeaveSummary, listEmployeeLeaveRequests]) {
    for (const [actorId, target, code] of [
      [employeeId, otherId, 403], [otherId, otherId, 403],
      [adminId, adminId, 404], [requestId, employeeId, 404], [adminId, requestId, 404],
      ["bad", employeeId, 400], [adminId, "bad", 400],
    ]) {
      await assert.rejects(service({ actorId, employeeId: target, ...range }), error => error.statusCode === code);
    }
    await service({ actorId: adminId, employeeId: otherId, ...range });
  }
});

test("invalid date/filter/page inputs are rejected before database reads", async () => {
  for (const change of [{ from: "2027-02-30" }, { to: "2027-01-01" }, { from: undefined }]) {
    await assert.rejects(getLeaveSummary({ actorId: employeeId, employeeId, ...range, ...change }), error => error.statusCode === 400);
  }
  for (const change of [{ status: "all" }, { page: "1" }, { page: 0 }, { limit: 101 },
    { page: Number.MAX_SAFE_INTEGER, limit: 100 }, { secret: true }]) {
    assert.throws(() => parseSharedLeaveHistory({ ...range, ...change }), error => error.statusCode === 400);
  }
});

test("history uses overlap, safe projection, stable pagination and all-status counts", async t => {
  mockAccounts(t);
  t.mock.method(Leave, "aggregate", async pipeline => {
    assert.deepEqual(pipeline[0].$match.startDate, { $lte: range.to });
    assert.deepEqual(pipeline[0].$match.endDate, { $gte: range.from });
    assert.deepEqual(pipeline[1].$sort, { createdAt: -1, _id: -1 });
    const items = pipeline[2].$facet.items;
    assert.deepEqual(items[0], { $match: { status: "pending" } });
    assert.deepEqual(items[1], { $skip: 2 });
    assert.deepEqual(items[2], { $limit: 2 });
    assert.deepEqual(Object.keys(items[3].$project).sort(), ["_id", "type", "startDate", "endDate", "days", "status", "createdAt"].sort());
    return [{ items: [], statusCounts: [{ _id: "pending", count: 1 }, { _id: "approved", count: 2 }] }];
  });
  const result = await listEmployeeLeaveRequests({ actorId: employeeId, employeeId, ...range, status: "pending", page: 2, limit: 2 });
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.counts, { total: 3, approved: 2, pending: 1, rejected: 0, cancelled: 0 });
  assert.deepEqual(result.pagination, { page: 2, limit: 2, total: 1, totalPages: 1 });
});

test("history remains available for legacy records and excludes all private metadata", async t => {
  mockAccounts(t);
  t.mock.method(Leave, "aggregate", async () => [{ items: [{ ...request(), reason: "Private",
    remark: "Private", attachment: { key: "private" }, __v: 5 }], statusCounts: [{ _id: "approved", count: 1 }] }]);
  const result = await listEmployeeLeaveRequests({ actorId: adminId, employeeId, ...range });
  assert.equal(result.items[0].days, 3);
  assert.deepEqual(Object.keys(result.items[0]).sort(), ["_id", "type", "startDate", "endDate", "days", "status", "createdAt"].sort());
});

function mockSnapshotDecision(t, { closures = [], writeFailure = false } = {}) {
  const leave = request({ type: "permission", status: "pending" });
  const session = {};
  const state = { writes: 0, guards: 0 };
  const sessionQuery = value => {
    const result = query(value);
    result.session = supplied => { assert.equal(supplied, session); return result; };
    return result;
  };
  t.mock.method(mongoose.connection, "transaction", callback => callback(session));
  t.mock.method(Employee, "findById", () => sessionQuery({ role: "admin", status: "active" }));
  t.mock.method(Employee, "findOneAndUpdate", (filter, update, options) => {
    assert.equal(options.session, session);
    assert.deepEqual(update, { $inc: { __v: 1 } });
    state.guards++;
    return query({ role: "employee", status: "active", department: departmentId });
  });
  t.mock.method(Leave, "findById", () => sessionQuery(leave));
  t.mock.method(Leave, "exists", () => sessionQuery(null));
  t.mock.method(Leave, "findOneAndUpdate", (filter, update, options) => {
    assert.equal(filter.status, "pending");
    assert.equal(options.session, session);
    state.writes++;
    if (writeFailure) throw new Error("Write failed");
    return query({ _id: requestId, ...update.$set });
  });
  const previousDepartment = mongoose.models.Department;
  const previousHoliday = mongoose.models.Holiday;
  mongoose.models.Department = { findById: () => sessionQuery({ workingDays }) };
  mongoose.models.Holiday = { find: filter => {
    assert.equal(filter.officeClosed, true);
    assert.deepEqual(filter.date, { $gte: leave.startDate, $lte: leave.endDate });
    return sessionQuery(closures.map(date => ({ date })));
  } };
  t.after(() => {
    if (previousDepartment) mongoose.models.Department = previousDepartment;
    else delete mongoose.models.Department;
    if (previousHoliday) mongoose.models.Holiday = previousHoliday;
    else delete mongoose.models.Holiday;
  });
  return state;
}

test("changed snapshot-backed approval fails before decision write; rejection still works", async t => {
  const state = mockSnapshotDecision(t, { closures: ["2027-02-01"] });
  await assert.rejects(decideLeaveRequest({ actorId: adminId, requestId, input: { decision: "approved" } }), error => error.statusCode === 409);
  assert.equal(state.writes, 0);
  const result = await decideLeaveRequest({ actorId: adminId, requestId, input: { decision: "rejected" } });
  assert.equal(result.status, "rejected");
  assert.equal(state.guards, 2);
});

test("unchanged snapshot approval succeeds and does not expose the basis", async t => {
  const state = mockSnapshotDecision(t);
  const result = await decideLeaveRequest({ actorId: adminId, requestId, input: { decision: "approved" } });
  assert.equal(result.status, "approved");
  assert.equal(state.writes, 1);
  assert.equal(result.calendarSnapshot, undefined);
});

test("snapshot-backed monthly reads require no current department/holiday sources", async t => {
  mockAccounts(t);
  t.mock.method(Leave, "find", () => query([request()]));
  const result = await getMyMonthlyUsage({ employeeId, query: { year: "2027" } });
  assert.equal(result.months[0].paidApprovedDays, 1);
  assert.equal(result.months[1].paidApprovedDays, 2);
});
