import { withTestActor } from "./helpers/auth.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { Employee } from "../src/modules/employees/employee.model.js";
import { Leave } from "../src/modules/leave/leave.model.js";
import { getAdminLeaveRequests, getLeaveRequest } from "../src/modules/leave/leave.service.js";
import { parseAdminLeaveListQuery } from "../src/modules/leave/leave.validation.js";
import { leaveRouter } from "../src/modules/leave/leave.routes.js";
import { errorHandler } from "../src/middlewares/errorHandler.js";

const adminId = "100000000000000000000003";
const employeeId = "100000000000000000000001";
const requestId = "500000000000000000000001";
const activeAdmin = { role: "admin", status: "active" };

function mockAdmin(t, actor = activeAdmin) {
  return t.mock.method(Employee, "findById", (id) => {
    assert.equal(id, adminId);
    return { select: async () => actor };
  });
}

test("Admin list validates employee filters and reuses strict list validation", () => {
  assert.deepEqual(parseAdminLeaveListQuery({ employeeId, page: "2" }), {
    employeeId, sortBy: "date", page: 2, limit: 20,
  });
  for (const query of [
    null, [], { employeeId: "" }, { employeeId: "invalid" },
    { employeeId: { $ne: null } }, { employeeId: [employeeId] },
    { status: ["pending", "approved"] }, { status: "unknown" },
    { type: "unknown" }, { from: "2026-02-30" },
    { from: "2026-12-02", to: "2026-12-01" }, { limit: "101" },
    { page: "0" }, { page: "1.5" }, { page: "9007199254740991", limit: "100" },
    { sortBy: "passwordHash" }, { role: "admin" }, { search: "a".repeat(201) },
  ]) {
    assert.throws(() => parseAdminLeaveListQuery(query), (error) => error.statusCode === 400);
  }
});

test("Admin list filters the target employee, paginates, and projects only review identity", async (t) => {
  mockAdmin(t);
  const item = { _id: requestId, employeeId, employee: { _id: employeeId, fullName: "Example", email: "example@test.invalid" } };
  t.mock.method(Leave, "aggregate", async (pipeline) => {
    assert.equal(pipeline[0].$match.employeeId.toString(), employeeId);
    assert.equal(pipeline[0].$match.type, "paid");
    assert.deepEqual(pipeline[0].$match.startDate, { $gte: "2026-01-01", $lte: "2026-12-31" });
    assert.equal(pipeline[0].$match.status, undefined);
    assert.deepEqual(pipeline[1].$sort, { status: 1, createdAt: -1, _id: -1 });
    const stages = pipeline[2].$facet.items;
    assert.deepEqual(stages.slice(0, 3), [{ $match: { status: "pending" } }, { $skip: 2 }, { $limit: 2 }]);
    assert.deepEqual(stages[3].$lookup, {
      from: Employee.collection.name, localField: "employeeId", foreignField: "_id",
      pipeline: [{ $project: { fullName: 1, email: 1 } }], as: "employee",
    });
    assert.deepEqual(Object.keys(stages[4].$project).sort(),
      ["_id", "type", "startDate", "endDate", "days", "reason", "attachment", "status", "createdAt", "employeeId", "employee"].sort());
    assert.deepEqual(stages[4].$project.employee, { $ifNull: [{ $arrayElemAt: ["$employee", 0] }, null] });
    return [{ items: [item], statusCounts: [{ _id: "pending", count: 3 }, { _id: "approved", count: 1 }] }];
  });
  const result = await getAdminLeaveRequests({ actorId: adminId, query: {
    employeeId, type: "paid", status: "pending", from: "2026-01-01", to: "2026-12-31",
    page: "2", limit: "2", sortBy: "status",
  } });
  assert.deepEqual(result.items, [{ ...item, attachment: null }]);
  assert.deepEqual(result.counts, { total: 4, pending: 3, approved: 1, rejected: 0, cancelled: 0 });
  assert.deepEqual(result.pagination, { page: 2, limit: 2, total: 3, totalPages: 2 });
});

test("Admin default list spans employees, uses literal search, and handles empty results", async (t) => {
  mockAdmin(t);
  let currentMatch;
  t.mock.method(Leave, "aggregate", async (pipeline) => {
    currentMatch = pipeline[0].$match;
    assert.equal(currentMatch.employeeId, undefined);
    assert.deepEqual(pipeline[1].$sort, { createdAt: -1, _id: -1 });
    return [{ items: [], statusCounts: [] }];
  });
  const result = await getAdminLeaveRequests({ actorId: adminId });
  assert.deepEqual(currentMatch, {});
  assert.deepEqual(result.items, []);
  assert.equal(result.counts.total, 0);
  assert.deepEqual(result.pagination, { page: 1, limit: 20, total: 0, totalPages: 0 });
  await getAdminLeaveRequests({ actorId: adminId, query: { search: ".*[" } });
  const expression = new RegExp(currentMatch.$or[0].reason.$regex, "i");
  assert.equal(expression.test("literal .*[ text"), true);
  assert.equal(expression.test("unrelated"), false);
  await getAdminLeaveRequests({ actorId: adminId, query: { search: "Permission Leave" } });
  assert.deepEqual(currentMatch.$or[1], { type: { $in: ["permission"] } });
});

test("Admin list rejects invalid, missing, employee, and inactive actors before reading requests", async (t) => {
  let actor;
  const accountQuery = t.mock.method(Employee, "findById", () => ({ select: async () => actor }));
  const aggregate = t.mock.method(Leave, "aggregate", () => { throw new Error("Must not read requests"); });
  await assert.rejects(getAdminLeaveRequests({ actorId: "invalid" }), (error) => error.statusCode === 400);
  assert.equal(accountQuery.mock.callCount(), 0);
  for (const [record, status] of [
    [null, 404], [{ role: "employee", status: "active" }, 403],
    [{ role: "admin", status: "pending" }, 403], [{ role: "admin", status: "disabled" }, 403],
    [{ role: "admin", status: "rejected" }, 403],
  ]) {
    actor = record;
    await assert.rejects(getAdminLeaveRequests({ actorId: adminId }), (error) => error.statusCode === status);
  }
  assert.equal(aggregate.mock.callCount(), 0);
});

test("invalid Admin filters do not run the review query", async (t) => {
  mockAdmin(t);
  const aggregate = t.mock.method(Leave, "aggregate", () => { throw new Error("Must not query"); });
  await assert.rejects(getAdminLeaveRequests({ actorId: adminId, query: { employeeId: "bad" } }),
    (error) => error.statusCode === 400);
  assert.equal(aggregate.mock.callCount(), 0);
});

test("Admin list propagates account and request database failures", async (t) => {
  const failure = new Error("Simulated database failure");
  const accountQuery = mockAdmin(t);
  t.mock.method(Leave, "aggregate", async () => { throw failure; });
  await assert.rejects(getAdminLeaveRequests({ actorId: adminId }), (error) => error === failure);
  accountQuery.mock.mockImplementation(() => ({ select: async () => { throw failure; } }));
  await assert.rejects(getAdminLeaveRequests({ actorId: adminId }), (error) => error === failure);
});

function mockAdminDetails(t, { missingLeave = false, missingEmployee = false } = {}) {
  t.mock.method(Employee, "findById", (id) => ({ select: (fields) => {
    if (id === adminId) {
      assert.equal(fields, "role status");
      return Promise.resolve(activeAdmin);
    }
    assert.equal(id, employeeId);
    assert.equal(fields, "fullName email");
    return { lean: async () => missingEmployee ? null : {
      _id: employeeId, fullName: "Example", email: "example@test.invalid",
      passwordHash: "private", phone: "private", profilePhoto: { storageKey: "private" },
    } };
  } }));
  t.mock.method(Leave, "findOne", (filter) => {
    assert.deepEqual(filter, { _id: requestId });
    return { select: (fields) => {
      assert.ok(fields.includes("employeeId"));
      assert.ok(fields.includes("decidedBy"));
      assert.ok(fields.includes("+attachment"));
      return { lean: async () => missingLeave ? null : {
        _id: requestId, employeeId, type: "paid", startDate: "2026-01-05", endDate: "2026-01-05",
        days: 1, reason: "Example", status: "pending", remark: "",
        attachment: { storageKey: "private", mimeType: "image/png", sizeBytes: 68, uploadedAt: "2026-12-07T00:00:00.000Z" }, __v: 9,
      } };
    } };
  });
}

test("Admin can read another employee's historical request with minimal identity and null decisions", async (t) => {
  mockAdminDetails(t);
  const result = await getLeaveRequest({ actorId: adminId, requestId });
  assert.equal(result._id, requestId);
  assert.equal(result.employeeId, employeeId);
  assert.deepEqual(result.employee, { _id: employeeId, fullName: "Example", email: "example@test.invalid" });
  assert.equal(result.decidedBy, null);
  assert.equal(result.decidedAt, null);
  assert.equal(result.remark, null);
  assert.deepEqual(result.attachment, { mimeType: "image/png", sizeBytes: 68, uploadedAt: "2026-12-07T00:00:00.000Z", url: `/api/leave/requests/${requestId}/attachment` });
  assert.ok(!Object.hasOwn(result, "__v"));
});

test("Admin details return 404 for a missing request", async (t) => {
  mockAdminDetails(t, { missingLeave: true });
  await assert.rejects(getLeaveRequest({ actorId: adminId, requestId }), (error) => error.statusCode === 404);
});

test("Admin details preserve decision metadata for every finalized status", async (t) => {
  mockAdminDetails(t);
  let status;
  const decidedAt = new Date("2026-11-30T05:00:00.000Z");
  t.mock.method(Leave, "findOne", (filter) => {
    assert.deepEqual(filter, { _id: requestId });
    return { select: () => ({ lean: async () => ({
      _id: requestId, employeeId, status, decidedBy: adminId, decidedAt, remark: "Reviewed",
    }) }) };
  });
  for (status of ["approved", "rejected", "cancelled"]) {
    const result = await getLeaveRequest({ actorId: adminId, requestId });
    assert.equal(result.status, status);
    assert.equal(result.decidedBy, adminId);
    assert.equal(result.decidedAt, decidedAt);
    assert.equal(result.remark, "Reviewed");
  }
});

test("Admin can still view retained requests when the target account is absent", async (t) => {
  mockAdminDetails(t, { missingEmployee: true });
  const result = await getLeaveRequest({ actorId: adminId, requestId });
  assert.equal(result.employee, null);
  assert.equal(result.employeeId, employeeId);
});

test("Admin details propagate identity-source failures", async (t) => {
  mockAdminDetails(t);
  const failure = new Error("Identity source unavailable");
  t.mock.method(Employee, "findById", (id) => ({ select: () => id === adminId
    ? Promise.resolve(activeAdmin) : { lean: async () => { throw failure; } } }));
  await assert.rejects(getLeaveRequest({ actorId: adminId, requestId }), (error) => error === failure);
});

test("Admin list/details HTTP routes enforce roles, stored account state, and response contracts", async (t) => {
  mockAdminDetails(t);
  t.mock.method(Leave, "aggregate", async () => [{ items: [], statusCounts: [] }]);
  let actor = { id: adminId, role: "admin" };
  const app = express();
  // Test-only identity fixture. The production app still requires real Auth.
  app.use(withTestActor(() => actor));
  app.use("/api/leave", leaveRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/api/leave`;

  const list = await fetch(`${base}/requests?status=pending`);
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), {
    success: true, message: "Leave requests retrieved", data: [],
    counts: { total: 0, pending: 0, approved: 0, rejected: 0, cancelled: 0 },
    pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
  });
  const details = await fetch(`${base}/requests/${requestId}`);
  assert.equal(details.status, 200);
  assert.equal((await details.json()).data.employee._id, employeeId);
  const originalFindOne = Leave.findOne;
  const missingQuery = t.mock.method(Leave, "findOne", () => ({ select: () => ({ lean: async () => null }) }));
  const missingDetails = await fetch(`${base}/requests/${requestId}`);
  assert.equal(missingDetails.status, 404);
  await missingDetails.arrayBuffer();
  missingQuery.mock.mockImplementation(originalFindOne);
  const invalid = await fetch(`${base}/requests?employeeId=invalid`);
  assert.equal(invalid.status, 400);
  await invalid.arrayBuffer();
  const repeated = await fetch(`${base}/requests?status=pending&status=approved`);
  assert.equal(repeated.status, 400);
  await repeated.arrayBuffer();
  const invalidId = await fetch(`${base}/requests/invalid`);
  assert.equal(invalidId.status, 400);
  await invalidId.arrayBuffer();
  const selfService = await fetch(`${base}/requests/me`);
  assert.equal(selfService.status, 403);
  await selfService.arrayBuffer();

  actor = { id: employeeId, role: "employee" };
  const employeeList = await fetch(`${base}/requests`);
  assert.equal(employeeList.status, 403);
  await employeeList.arrayBuffer();
  actor = { id: adminId, role: "manager" };
  const unsupportedAccount = t.mock.method(Employee, "findById", () => ({
    select: async () => ({ role: "manager", status: "active" }),
  }));
  const unsupported = await fetch(`${base}/requests/${requestId}`);
  assert.equal(unsupported.status, 403);
  await unsupported.arrayBuffer();
  unsupportedAccount.mock.restore();
  actor = undefined;
  for (const path of ["/requests", `/requests/${requestId}`]) {
    const response = await fetch(base + path);
    assert.equal(response.status, 401);
    await response.arrayBuffer();
  }

  actor = { id: adminId, role: "admin" };
  t.mock.method(Employee, "findById", () => ({ select: async () => ({ role: "employee", status: "active" }) }));
  const staleAdmin = await fetch(`${base}/requests`);
  assert.equal(staleAdmin.status, 403);
  await staleAdmin.arrayBuffer();
  t.mock.method(Employee, "findById", () => ({ select: async () => ({ role: "admin", status: "disabled" }) }));
  const disabled = await fetch(`${base}/requests/${requestId}`);
  assert.equal(disabled.status, 403);
  await disabled.arrayBuffer();

  t.mock.method(Employee, "findById", () => ({ select: async () => activeAdmin }));
  t.mock.method(Leave, "aggregate", async () => { throw new Error("Private database failure"); });
  const failure = await fetch(`${base}/requests`);
  assert.equal(failure.status, 500);
  assert.ok(!JSON.stringify(await failure.json()).includes("Private database failure"));
});
