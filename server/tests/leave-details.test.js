import assert from "node:assert/strict";
import test from "node:test";
import { Employee } from "../src/modules/employees/employee.model.js";
import { Leave } from "../src/modules/leave/leave.model.js";
import { getLeaveRequest } from "../src/modules/leave/leave.service.js";

const employeeId = "100000000000000000000001";
const requestId = "500000000000000000000001";
const activeEmployee = { role: "employee", status: "active" };

test("request details use an owner-scoped query and return only safe fields", async (t) => {
  t.mock.method(Employee, "findById", (id) => {
    assert.equal(id, employeeId);
    return { select: async () => activeEmployee };
  });
  t.mock.method(Leave, "findOne", (filter) => {
    assert.deepEqual(filter, { _id: requestId, employeeId });
    return { select: (fields) => {
      assert.ok(!fields.includes("decidedBy"));
      assert.ok(fields.includes("+attachment"));
      return { lean: async () => ({
        _id: requestId, employeeId, type: "paid", startDate: "2026-12-03", endDate: "2026-12-04",
        days: 2, reason: "Personal commitment", status: "pending", remark: "",
        decidedBy: "100000000000000000000003", attachment: { storageKey: "private/file", mimeType: "image/png", sizeBytes: 68, uploadedAt: "2026-12-07T00:00:00Z" },
        createdAt: new Date("2026-11-30T05:00:00.000Z"),
        updatedAt: new Date("2026-11-30T05:00:00.000Z"),
      }) };
    } };
  });

  const result = await getLeaveRequest({ actorId: employeeId, requestId });
  assert.equal(result._id, requestId);
  assert.equal(result.status, "pending");
  assert.equal(result.remark, null);
  assert.equal(result.decidedAt, null);
  assert.ok(!Object.hasOwn(result, "employeeId"));
  assert.ok(!Object.hasOwn(result, "decidedBy"));
  assert.deepEqual(result.attachment, { mimeType: "image/png", sizeBytes: 68, uploadedAt: "2026-12-07T00:00:00Z", url: `/api/leave/requests/${requestId}/attachment` });
});

test("missing and other employees' requests return the same not-found error", async (t) => {
  t.mock.method(Employee, "findById", () => ({ select: async () => activeEmployee }));
  t.mock.method(Leave, "findOne", (filter) => {
    assert.equal(filter.employeeId, employeeId);
    return { select: () => ({ lean: async () => null }) };
  });
  await assert.rejects(getLeaveRequest({ actorId: employeeId, requestId }),
    (error) => error.statusCode === 404 && error.message === "Leave request not found");
});

test("invalid account/request IDs fail before database queries", async (t) => {
  const query = t.mock.method(Employee, "findById", () => { throw new Error("Must not query"); });
  await assert.rejects(getLeaveRequest({ actorId: "invalid", requestId }), (error) => error.statusCode === 400);
  await assert.rejects(getLeaveRequest({ actorId: employeeId, requestId: "invalid" }), (error) => error.statusCode === 400);
  assert.equal(query.mock.callCount(), 0);
});

test("missing, inactive, and unsupported accounts cannot read details", async (t) => {
  let record;
  t.mock.method(Employee, "findById", () => ({ select: async () => record }));
  const query = t.mock.method(Leave, "findOne", () => { throw new Error("Must not query leave"); });
  for (const [employee, status] of [
    [null, 404], [{ role: "employee", status: "pending" }, 403],
    [{ role: "employee", status: "disabled" }, 403], [{ role: "admin", status: "disabled" }, 403], [{ role: "manager", status: "active" }, 403],
  ]) {
    record = employee;
    await assert.rejects(getLeaveRequest({ actorId: employeeId, requestId }), (error) => error.statusCode === status);
  }
  assert.equal(query.mock.callCount(), 0);
});

test("request detail database errors propagate", async (t) => {
  t.mock.method(Employee, "findById", () => ({ select: async () => activeEmployee }));
  const failure = new Error("Simulated outage");
  t.mock.method(Leave, "findOne", () => ({ select: () => ({ lean: async () => { throw failure; } }) }));
  await assert.rejects(getLeaveRequest({ actorId: employeeId, requestId }), (error) => error === failure);
});
