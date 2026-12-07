import assert from "node:assert/strict";
import test from "node:test";
import { Employee } from "../src/modules/employees/employee.model.js";
import { Leave } from "../src/modules/leave/leave.model.js";
import { parseLeaveListQuery } from "../src/modules/leave/leave.validation.js";
import { getMyLeaveRequests } from "../src/modules/leave/leave.service.js";

const employeeId = "100000000000000000000001";
const activeEmployee = { role: "employee", status: "active" };

test("list filters have pagination defaults and reject invalid or injected values", () => {
  assert.deepEqual(parseLeaveListQuery({}), { sortBy: "date", page: 1, limit: 20 });
  assert.equal(parseLeaveListQuery({ page: "2", limit: "5" }).page, 2);
  for (const query of [
    { employeeId: "100000000000000000000002" },
    { status: "completed" }, { type: "wfh" }, { sortBy: "passwordHash" },
    { page: "0" }, { page: "1.5" }, { page: "abc" }, { limit: "101" },
    { page: "9007199254740991", limit: "100" },
    { status: { $ne: "rejected" } }, { page: ["1", "2"] },
    { from: "2026-02-30" }, { to: "" }, { from: "2026-12-02", to: "2026-12-01" },
  ]) {
    assert.throws(() => parseLeaveListQuery(query), (error) => error.statusCode === 400);
  }
});

test("listing scopes to the actor and returns selected-status pagination with all status counts", async (t) => {
  t.mock.method(Employee, "findById", (id) => {
    assert.equal(id, employeeId);
    return { select: async () => activeEmployee };
  });
  const item = { _id: "500000000000000000000001", type: "paid", status: "pending" };
  t.mock.method(Leave, "aggregate", async (pipeline) => {
    const match = pipeline[0].$match;
    assert.equal(match.employeeId.toString(), employeeId);
    assert.equal(match.type, "paid");
    assert.deepEqual(match.startDate, { $gte: "2026-01-01", $lte: "2026-12-31" });
    assert.equal(match.status, undefined);
    assert.deepEqual(pipeline[1].$sort, { status: 1, createdAt: -1, _id: -1 });
    const page = pipeline[2].$facet.items;
    assert.deepEqual(page.slice(0, 3), [{ $match: { status: "pending" } }, { $skip: 1 }, { $limit: 1 }]);
    assert.deepEqual(Object.keys(page[3].$project).sort(),
      ["_id", "type", "startDate", "endDate", "days", "reason", "attachment", "status", "createdAt"].sort());
    return [{ items: [item], statusCounts: [
      { _id: "pending", count: 2 }, { _id: "approved", count: 1 },
      { _id: "rejected", count: 1 }, { _id: "cancelled", count: 1 },
    ] }];
  });

  const result = await getMyLeaveRequests({ employeeId, query: {
    status: "pending", type: "paid", from: "2026-01-01", to: "2026-12-31",
    page: "2", limit: "1", sortBy: "status",
  } });
  assert.deepEqual(result.items, [{ ...item, attachment: null }]);
  assert.deepEqual(result.counts, { total: 5, pending: 2, approved: 1, rejected: 1, cancelled: 1 });
  assert.deepEqual(result.pagination, { page: 2, limit: 1, total: 2, totalPages: 2 });
});

test("search is literal and supports the displayed Permission Leave label", async (t) => {
  t.mock.method(Employee, "findById", () => ({ select: async () => activeEmployee }));
  let currentMatch;
  t.mock.method(Leave, "aggregate", async (pipeline) => {
    currentMatch = pipeline[0].$match;
    assert.deepEqual(pipeline[1].$sort, { createdAt: -1, _id: -1 });
    return [{ items: [], statusCounts: [] }];
  });
  await getMyLeaveRequests({ employeeId, query: { search: ".*[" } });
  const expression = new RegExp(currentMatch.$or[0].reason.$regex, "i");
  assert.equal(expression.test("Literal .*[ text"), true);
  assert.equal(expression.test("unrelated text"), false);
  await getMyLeaveRequests({ employeeId, query: { search: "Permission Leave" } });
  assert.deepEqual(currentMatch.$or[1], { type: { $in: ["permission"] } });
});

test("empty results return an empty list and zero totals", async (t) => {
  t.mock.method(Employee, "findById", () => ({ select: async () => activeEmployee }));
  t.mock.method(Leave, "aggregate", async () => [{ items: [], statusCounts: [] }]);
  const result = await getMyLeaveRequests({ employeeId });
  assert.deepEqual(result.items, []);
  assert.equal(result.counts.total, 0);
  assert.deepEqual(result.pagination, { page: 1, limit: 20, total: 0, totalPages: 0 });
});

test("invalid, missing, inactive, and Admin accounts cannot query leave lists", async (t) => {
  let record;
  const employeeQuery = t.mock.method(Employee, "findById", () => ({ select: async () => record }));
  const aggregate = t.mock.method(Leave, "aggregate", async () => { throw new Error("Must not query leave"); });
  await assert.rejects(getMyLeaveRequests({ employeeId: "invalid" }), (error) => error.statusCode === 400);
  assert.equal(employeeQuery.mock.callCount(), 0);
  for (const [employee, status] of [[null, 404], [{ role: "employee", status: "disabled" }, 403], [{ role: "admin", status: "active" }, 403]]) {
    record = employee;
    await assert.rejects(getMyLeaveRequests({ employeeId }), (error) => error.statusCode === status);
  }
  assert.equal(aggregate.mock.callCount(), 0);
});

test("list database failures propagate instead of becoming empty successful results", async (t) => {
  t.mock.method(Employee, "findById", () => ({ select: async () => activeEmployee }));
  const failure = new Error("Simulated outage");
  t.mock.method(Leave, "aggregate", async () => { throw failure; });
  await assert.rejects(getMyLeaveRequests({ employeeId }), (error) => error === failure);
});
