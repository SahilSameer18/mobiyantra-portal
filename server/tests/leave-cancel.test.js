import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import { Employee } from "../src/modules/employees/employee.model.js";
import { Leave } from "../src/modules/leave/leave.model.js";
import { cancelMyLeaveRequest } from "../src/modules/leave/leave.service.js";

const employeeId = "100000000000000000000001";
const requestId = "500000000000000000000001";

function setup(t, options = {}) {
  const session = {};
  const state = { status: options.status ?? "pending", updates: 0 };
  t.mock.method(mongoose.connection, "transaction", async (callback) => callback(session));
  t.mock.method(Employee, "findOneAndUpdate", (filter, update, queryOptions) => {
    assert.deepEqual(filter, { _id: employeeId });
    assert.deepEqual(update, { $inc: { __v: 1 } });
    assert.equal(queryOptions.session, session);
    return { select: async () => Object.hasOwn(options, "employee")
      ? options.employee : { role: "employee", status: "active" } };
  });
  t.mock.method(Leave, "findOneAndUpdate", (filter, update, queryOptions) => {
    assert.deepEqual(filter, { _id: requestId, employeeId, status: "pending" });
    assert.deepEqual(update, { $set: { status: "cancelled" } });
    assert.equal(queryOptions.session, session);
    assert.equal(queryOptions.runValidators, true);
    if (options.approveBeforeUpdate) state.status = "approved";
    return { select: () => ({ lean: async () => {
      if (options.notOwned || state.status !== "pending") return null;
      state.status = "cancelled";
      state.updates += 1;
      return { _id: requestId, status: state.status, updatedAt: new Date("2026-11-30T06:00:00.000Z") };
    } }) };
  });
  t.mock.method(Leave, "exists", (filter) => {
    assert.deepEqual(filter, { _id: requestId, employeeId });
    return { session: async (value) => {
      assert.equal(value, session);
      return options.notOwned ? null : { _id: requestId };
    } };
  });
  // Cancellation must not read usage or credit a balance that was never deducted.
  t.mock.method(Leave, "find", () => { throw new Error("Must not calculate/restore balance"); });
  return state;
}

test("owner can cancel Pending leave once without restoring balance", async (t) => {
  const state = setup(t);
  const result = await cancelMyLeaveRequest({ employeeId, requestId });
  assert.equal(result._id, requestId);
  assert.equal(result.status, "cancelled");
  assert.equal(state.updates, 1);
  await assert.rejects(cancelMyLeaveRequest({ employeeId, requestId }), (error) => error.statusCode === 409);
  assert.equal(state.updates, 1);
});

test("Approved, Rejected, and Cancelled leave cannot be cancelled", async (t) => {
  for (const status of ["approved", "rejected", "cancelled"]) {
    await t.test(status, async (child) => {
      const state = setup(child, { status });
      await assert.rejects(cancelMyLeaveRequest({ employeeId, requestId }), (error) => error.statusCode === 409);
      assert.equal(state.updates, 0);
    });
  }
});

test("conditional cancellation cannot overwrite a request changed to Approved", async (t) => {
  const state = setup(t, { approveBeforeUpdate: true });
  await assert.rejects(cancelMyLeaveRequest({ employeeId, requestId }), (error) => error.statusCode === 409);
  assert.equal(state.status, "approved");
  assert.equal(state.updates, 0);
});

test("other employees' or missing requests return not found", async (t) => {
  const state = setup(t, { notOwned: true });
  await assert.rejects(cancelMyLeaveRequest({ employeeId, requestId }),
    (error) => error.statusCode === 404 && error.message === "Leave request not found");
  assert.equal(state.updates, 0);
});

test("invalid IDs fail before transactions", async (t) => {
  const transaction = t.mock.method(mongoose.connection, "transaction", () => { throw new Error("Must not transact"); });
  await assert.rejects(cancelMyLeaveRequest({ employeeId: "bad", requestId }), (error) => error.statusCode === 400);
  await assert.rejects(cancelMyLeaveRequest({ employeeId, requestId: "bad" }), (error) => error.statusCode === 400);
  assert.equal(transaction.mock.callCount(), 0);
});

test("inactive/missing accounts cannot cancel", async (t) => {
  for (const [employee, status] of [[null, 404], [{ role: "employee", status: "disabled" }, 403], [{ role: "admin", status: "active" }, 403]]) {
    await t.test(String(status), async (child) => {
      const state = setup(child, { employee });
      await assert.rejects(cancelMyLeaveRequest({ employeeId, requestId }), (error) => error.statusCode === status);
      assert.equal(state.updates, 0);
    });
  }
});

test("transaction failures propagate", async (t) => {
  const failure = new Error("Simulated transaction failure");
  t.mock.method(mongoose.connection, "transaction", async () => { throw failure; });
  await assert.rejects(cancelMyLeaveRequest({ employeeId, requestId }), (error) => error === failure);
});
