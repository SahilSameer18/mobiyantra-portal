import assert from "node:assert/strict";
import test from "node:test";
import { Employee } from "../src/modules/employees/employee.model.js";
import { Leave } from "../src/modules/leave/leave.model.js";
import { getLeaveBalance } from "../src/modules/leave/leave.service.js";
import { getTodayIST } from "../src/utils/dates.js";

const employeeId = "100000000000000000000001";

test("balance queries only the target employee's approved paid usage, including future approvals", async (t) => {
  const today = getTodayIST();
  t.mock.method(Employee, "findById", (id) => {
    assert.equal(id, employeeId);
    return { select: async () => ({ joinDate: today, status: "active", role: "employee" }) };
  });
  t.mock.method(Leave, "find", (filter) => {
    assert.deepEqual(filter, { employeeId, type: "paid", status: "approved" });
    return { select: async () => [{ days: 1 }] };
  });

  const balance = await getLeaveBalance({ employeeId });
  assert.equal(balance.asOfDate, today);
  assert.equal(balance.paidAccruedDays, 1);
  assert.equal(balance.paidUsedDays, 1);
  assert.equal(balance.paidAvailableDays, 0);
  assert.equal(balance.permissionUnlimited, true);
});

test("no recorded approved usage leaves current credits available", async (t) => {
  t.mock.method(Employee, "findById", () => ({
    select: async () => ({ joinDate: getTodayIST(), status: "active", role: "employee" }),
  }));
  t.mock.method(Leave, "find", () => ({ select: async () => [] }));
  assert.equal((await getLeaveBalance({ employeeId })).paidAvailableDays, 1);
});

test("invalid identity is rejected before querying MongoDB", async (t) => {
  const query = t.mock.method(Employee, "findById", () => { throw new Error("Must not query"); });
  await assert.rejects(getLeaveBalance({ employeeId: "invalid" }), (error) => error.statusCode === 400);
  assert.equal(query.mock.callCount(), 0);
});

test("missing, inactive, Admin, and missing-join-date accounts fail before usage is read", async (t) => {
  let record;
  t.mock.method(Employee, "findById", () => ({ select: async () => record }));
  const usage = t.mock.method(Leave, "find", () => { throw new Error("Must not query usage"); });

  for (const [employee, statusCode] of [
    [null, 404],
    [{ status: "pending", role: "employee" }, 403],
    [{ status: "disabled", role: "employee" }, 403],
    [{ status: "active", role: "admin" }, 403],
    [{ status: "active", role: "employee", joinDate: null }, 409],
  ]) {
    record = employee;
    await assert.rejects(getLeaveBalance({ employeeId }), (error) => error.statusCode === statusCode);
  }
  assert.equal(usage.mock.callCount(), 0);
});

test("database failures propagate instead of returning a fabricated balance", async (t) => {
  t.mock.method(Employee, "findById", () => ({
    select: async () => ({ joinDate: getTodayIST(), status: "active", role: "employee" }),
  }));
  const failure = new Error("Simulated outage");
  t.mock.method(Leave, "find", () => ({ select: async () => { throw failure; } }));
  await assert.rejects(getLeaveBalance({ employeeId }), (error) => error === failure);
});
