import { withTestActor } from "./helpers/auth.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import mongoose from "mongoose";
import { Employee } from "../src/modules/employees/employee.model.js";
import { Leave } from "../src/modules/leave/leave.model.js";
import { decideLeaveRequest, getLeaveBalance, getMyMonthlyUsage, cancelMyLeaveRequest } from "../src/modules/leave/leave.service.js";
import { parseLeaveDecision } from "../src/modules/leave/leave.validation.js";
import { getTodayIST } from "../src/utils/dates.js";
import { leaveRouter } from "../src/modules/leave/leave.routes.js";
import { errorHandler } from "../src/middlewares/errorHandler.js";

const adminId = "100000000000000000000003";
const employeeId = "100000000000000000000001";
const requestId = "500000000000000000000001";

function setup(t, options = {}) {
  const session = {};
  const state = {
    actor: Object.hasOwn(options, "actor") ? options.actor : { role: "admin", status: "active" },
    employee: Object.hasOwn(options, "employee") ? options.employee : {
      role: "employee", status: "active", joinDate: getTodayIST(),
    },
    requests: [{
      _id: requestId, employeeId, type: "paid", status: "pending",
      startDate: "2026-01-05", endDate: "2026-01-05", days: 1,
      ...options.leave,
    }],
    writes: 0, locks: 0, usageReads: 0, overlapReads: 0,
  };
  let inTransaction = false;
  // These query/transaction fixtures verify service behavior and session wiring,
  // not MongoDB's actual concurrency, retries, or rollback implementation.
  const query = (getValue, hasSession = false) => {
    const result = {
      select: () => result,
      session: (value) => { assert.equal(value, session); hasSession = true; return result; },
      lean: () => result,
      then: (resolve, reject) => Promise.resolve().then(() => {
        if (inTransaction) assert.equal(hasSession, true, "Transactional reads must share the session");
        return getValue();
      }).then(resolve, reject),
    };
    return result;
  };
  t.mock.method(mongoose.connection, "transaction", async (callback) => {
    const snapshot = structuredClone(state.requests);
    inTransaction = true;
    try { return await callback(session); }
    catch (error) { state.requests = snapshot; throw error; }
    finally { inTransaction = false; }
  });
  t.mock.method(Employee, "findById", (id) => query(() => {
    assert.ok([adminId, employeeId].includes(id));
    return id === adminId ? state.actor : state.employee;
  }));
  t.mock.method(Employee, "findOneAndUpdate", (filter, update, queryOptions) => {
    assert.deepEqual(filter, { _id: employeeId });
    assert.deepEqual(update, { $inc: { __v: 1 } });
    assert.equal(queryOptions.session, session);
    assert.equal(queryOptions.returnDocument, "after");
    state.locks += 1;
    return query(() => state.employee, true);
  });
  t.mock.method(Leave, "findById", (id) => query(() => state.requests.find((row) => row._id === id) ?? null));
  t.mock.method(Leave, "exists", (filter) => {
    assert.equal(filter.employeeId, employeeId);
    if (typeof filter._id === "string") {
      // Cancellation checks whether a non-Pending request still belongs to its owner.
      return query(() => state.requests.some((row) => row._id === filter._id) ? { _id: filter._id } : null);
    }
    assert.equal(filter.status, "approved");
    assert.ok(state.requests.some((row) => row._id === filter._id.$ne));
    state.overlapReads += 1;
    return query(() => options.overlap ? { _id: "500000000000000000000002" } : null);
  });
  t.mock.method(Leave, "find", (filter) => {
    assert.equal(filter.employeeId, employeeId);
    assert.equal(filter.type, "paid");
    assert.equal(filter.status, "approved");
    state.usageReads += 1;
    return query(() => [
      ...(options.used ?? []),
      ...state.requests.filter((row) => row.type === "paid" && row.status === "approved"),
    ]);
  });
  t.mock.method(Leave, "findOneAndUpdate", (filter, update, queryOptions) => {
    assert.equal(filter.employeeId, employeeId);
    assert.equal(filter.status, "pending");
    assert.ok(state.requests.some((row) => row._id === filter._id));
    assert.equal(queryOptions.session, session);
    assert.equal(queryOptions.runValidators, true);
    assert.equal(queryOptions.returnDocument, "after");
    return query(async () => {
      const row = state.requests.find((item) => item._id === filter._id);
      if (options.changeBeforeUpdate) row.status = options.changeBeforeUpdate;
      if (!row || row.status !== "pending") return null;
      if (options.writeFailure) throw options.writeFailure;
      const isCancellation = update.$set.status === "cancelled";
      if (!isCancellation) {
        assert.deepEqual(Object.keys(update.$set).sort(), ["status", "decidedBy", "decidedAt", "remark", "decisionEmail"].sort());
        assert.equal(update.$set.decisionEmail.status, 'queued');
        assert.equal(update.$set.decisionEmail.attempts, 0);
        assert.equal(update.$set.decisionEmail.nextAttemptAt, update.$set.decidedAt);
        assert.equal(update.$set.decidedBy, adminId);
        assert.ok(update.$set.decidedAt instanceof Date);
        await new Leave({ ...row, reason: "Example", ...update.$set }).validate();
      }
      Object.assign(row, update.$set, { updatedAt: new Date() });
      state.writes += 1;
      return { ...row, internalMetadata: "must not escape" };
    }, true);
  });
  return state;
}

const decide = (input = { decision: "approved" }, id = requestId) =>
  decideLeaveRequest({ actorId: adminId, requestId: id, input });

test("remark accepts 1000 trimmed characters and rejects 1001", () => {
  assert.equal(parseLeaveDecision({ decision: "approved", remark: `  ${"a".repeat(1000)}  ` }).remark.length, 1000);
  assert.throws(() => parseLeaveDecision({ decision: "approved", remark: "a".repeat(1001) }),
    (error) => error.statusCode === 400);
});

test("decision accepts only approved/rejected and optional trimmed/null remarks", () => {
  assert.deepEqual(parseLeaveDecision({ decision: "approved" }), { decision: "approved", remark: null });
  assert.deepEqual(parseLeaveDecision({ decision: "rejected", remark: "  Reviewed  " }), { decision: "rejected", remark: "Reviewed" });
  for (const remark of [null, "", "   "]) {
    assert.equal(parseLeaveDecision({ decision: "rejected", remark }).remark, null);
  }
  for (const input of [
    undefined, null, [], {}, { decision: "pending" }, { decision: "cancelled" },
    { decision: ["approved"] }, { status: "approved" },
    { decision: "approved", remark: 1 }, { decision: "approved", remark: {} },
    { decision: "approved", employeeId }, { decision: "approved", days: 0 },
    { decision: "approved", decidedBy: adminId }, { decision: "approved", decidedAt: "2026-01-01" },
    { decision: "approved", attachment: "https://example.invalid/file" },
  ]) {
    assert.throws(() => parseLeaveDecision(input), (error) => error.statusCode === 400);
  }
});

test("paid approval saves one decision, permits historical Monday, and changes balance once", async (t) => {
  const state = setup(t);
  assert.equal((await getLeaveBalance({ employeeId })).paidAvailableDays, 1);
  const before = Date.now();
  const result = await decide({ decision: "approved", remark: "  Approved  " });
  assert.equal(result.status, "approved");
  assert.equal(result.decidedBy, adminId);
  assert.equal(result.remark, "Approved");
  assert.ok(result.decidedAt.getTime() >= before && result.decidedAt.getTime() <= Date.now());
  assert.equal(result.internalMetadata, undefined);
  assert.equal(result.employeeId, undefined);
  assert.equal(state.writes, 1);
  assert.equal(state.locks, 1);
  assert.equal((await getLeaveBalance({ employeeId })).paidAvailableDays, 0);
  await assert.rejects(decide(), (error) => error.statusCode === 409);
  assert.equal(state.writes, 1);
  assert.equal((await getLeaveBalance({ employeeId })).paidAvailableDays, 0);
});

test("approval rechecks current balance across separate Pending requests", async (t) => {
  const state = setup(t);
  const secondId = "500000000000000000000002";
  state.requests.push({ ...state.requests[0], _id: secondId, startDate: "2026-01-09", endDate: "2026-01-09" });
  await decide();
  await assert.rejects(decide({ decision: "approved" }, secondId),
    (error) => error.statusCode === 409 && error.message === "Insufficient paid-leave balance");
  assert.equal(state.requests[1].status, "pending");
  assert.equal(state.writes, 1);
});

test("paid approval rejects insufficient balance and never counts future monthly credits", async (t) => {
  const state = setup(t, { leave: { days: 2, startDate: "2099-12-03", endDate: "2099-12-04" } });
  await assert.rejects(decide(), (error) => error.statusCode === 409 && error.message.includes("Insufficient"));
  assert.equal(state.requests[0].status, "pending");
  assert.equal(state.writes, 0);
});

test("approval includes already approved future paid usage", async (t) => {
  const state = setup(t, { used: [{ days: 1, startDate: "2099-01-01" }] });
  await assert.rejects(decide(), (error) => error.statusCode === 409 && error.message.includes("Insufficient"));
  assert.equal(state.writes, 0);
});

test("paid approval can use multiple carried days in one month", async (t) => {
  const join = new Date(`${getTodayIST()}T00:00:00.000Z`);
  join.setUTCDate(1);
  join.setUTCMonth(join.getUTCMonth() - 1);
  const state = setup(t, {
    employee: { role: "employee", status: "active", joinDate: join.toISOString().slice(0, 10) },
    leave: { days: 2, startDate: "2026-01-08", endDate: "2026-01-09" },
  });
  assert.equal((await getLeaveBalance({ employeeId })).paidAvailableDays, 2);
  await decide();
  assert.equal((await getLeaveBalance({ employeeId })).paidAvailableDays, 0);
  assert.equal(state.writes, 1);
});

test("paid approval rejects missing joining dates and corrupt recorded paid day counts", async (t) => {
  for (const options of [
    { employee: { role: "employee", status: "active", joinDate: null } },
    { used: [{ days: -1 }, { days: 2 }] }, { used: [{ days: 0 }] },
    { used: [{ days: 0.5 }] }, { used: [{ days: "1" }] },
  ]) {
    await t.test(JSON.stringify(options), async (child) => {
      const state = setup(child, options);
      await assert.rejects(decide(), (error) => error.statusCode === 409);
      assert.equal(state.writes, 0);
    });
  }
});

test("Permission approval needs no paid balance or joining date and allows historical Friday", async (t) => {
  const state = setup(t, {
    employee: { role: "employee", status: "active", joinDate: null },
    leave: { type: "permission", startDate: "2026-01-09", endDate: "2026-01-09" },
  });
  const result = await decide();
  assert.equal(result.status, "approved");
  assert.equal(result.remark, null);
  assert.equal(state.usageReads, 0);
  assert.equal(state.writes, 1);
});

test("rejection records optional remark and does not check or consume paid balance", async (t) => {
  const state = setup(t, { overlap: true, used: [{ days: 999 }] });
  const result = await decide({ decision: "rejected" });
  assert.equal(result.status, "rejected");
  assert.equal(result.remark, null);
  assert.equal(state.usageReads, 0);
  assert.equal(state.overlapReads, 0);
  assert.equal(state.writes, 1);
  await assert.rejects(decide({ decision: "rejected" }), (error) => error.statusCode === 409);
});

test("approval rejects conflicting Approved leave without changing Pending state", async (t) => {
  const state = setup(t, { overlap: true });
  await assert.rejects(decide(), (error) => error.statusCode === 409 && error.message.includes("overlap"));
  assert.equal(state.writes, 0);
});

test("Approved, Rejected, and Cancelled requests cannot be decided again", async (t) => {
  for (const status of ["approved", "rejected", "cancelled"]) {
    await t.test(status, async (child) => {
      const state = setup(child, { leave: { status } });
      await assert.rejects(decide(), (error) => error.statusCode === 409);
      await assert.rejects(decide({ decision: "rejected" }), (error) => error.statusCode === 409);
      assert.equal(state.locks, 0);
      assert.equal(state.writes, 0);
    });
  }
});

test("conditional decision cannot overwrite a request changed before its write", async (t) => {
  const state = setup(t, { changeBeforeUpdate: "cancelled" });
  await assert.rejects(decide(), (error) => error.statusCode === 409);
  assert.equal(state.writes, 0);
});

test("approval followed by cancellation and cancellation followed by approval remain forbidden", async (t) => {
  const state = setup(t);
  await decide();
  await assert.rejects(cancelMyLeaveRequest({ employeeId, requestId }), (error) => error.statusCode === 409);
  state.requests[0].status = "pending";
  await cancelMyLeaveRequest({ employeeId, requestId });
  await assert.rejects(decide(), (error) => error.statusCode === 409);
  assert.equal(state.requests[0].status, "cancelled");
  assert.equal(state.writes, 2);
});

test("decision rejects invalid input/IDs before starting a transaction", async (t) => {
  const transaction = t.mock.method(mongoose.connection, "transaction", () => { throw new Error("Must not transact"); });
  await assert.rejects(decideLeaveRequest({ actorId: "bad", requestId, input: { decision: "approved" } }),
    (error) => error.statusCode === 400);
  await assert.rejects(decide({}, "invalid"), (error) => error.statusCode === 400);
  await assert.rejects(decide({ decision: "cancelled" }), (error) => error.statusCode === 400);
  assert.equal(transaction.mock.callCount(), 0);
});

test("only a stored active Admin may decide requests", async (t) => {
  for (const [actor, status] of [
    [null, 404], [{ role: "employee", status: "active" }, 403],
    [{ role: "admin", status: "disabled" }, 403], [{ role: "admin", status: "pending" }, 403],
    [{ role: "admin", status: "rejected" }, 403],
  ]) {
    await t.test(JSON.stringify(actor), async (child) => {
      const state = setup(child, { actor });
      await assert.rejects(decide(), (error) => error.statusCode === status);
      assert.equal(state.locks, 0);
      assert.equal(state.writes, 0);
    });
  }
});

test("missing requests and unavailable target accounts cannot be decided", async (t) => {
  for (const employee of [null, { role: "employee", status: "disabled" }, { role: "admin", status: "active" }]) {
    await t.test(JSON.stringify(employee), async (child) => {
      const state = setup(child, { employee });
      await assert.rejects(decide(), (error) => error.statusCode === 409);
      assert.equal(state.writes, 0);
    });
  }
  const state = setup(t);
  state.requests = [];
  await assert.rejects(decide(), (error) => error.statusCode === 404);
  assert.equal(state.locks, 0);
});

test("malformed stored request dates, type, and days cannot be approved", async (t) => {
  for (const leave of [
    { days: 0 }, { days: 1.5 }, { type: "wfh" }, { startDate: "2026-02-30" },
    { endDate: "2026-01-01" },
  ]) {
    await t.test(JSON.stringify(leave), async (child) => {
      const state = setup(child, { leave });
      await assert.rejects(decide(), (error) => error.statusCode === 409);
      assert.equal(state.writes, 0);
    });
  }
});

test("database/transaction failures propagate without a successful decision", async (t) => {
  const failure = new Error("Simulated write failure");
  const state = setup(t, { writeFailure: failure });
  await assert.rejects(decide(), (error) => error === failure);
  assert.equal(state.requests[0].status, "pending");
  assert.equal(state.writes, 0);
  t.mock.method(mongoose.connection, "transaction", async () => { throw failure; });
  await assert.rejects(decide(), (error) => error === failure);
});

test("transaction retries return a single committed decision", async (t) => {
  const state = setup(t);
  // Driver-style retry simulation: the first callback's writes are rolled back.
  // This exercises repeatable service logic; it does not prove actual MongoDB retries.
  const initial = structuredClone(state.requests);
  const realFixture = mongoose.connection.transaction;
  t.mock.method(mongoose.connection, "transaction", async (callback) => {
    await realFixture(callback);
    state.requests = structuredClone(initial);
    return realFixture(callback);
  });
  const result = await decide();
  assert.equal(result.status, "approved");
  assert.equal(state.requests.filter((row) => row.status === "approved").length, 1);
  assert.equal((await getLeaveBalance({ employeeId })).paidAvailableDays, 0);
});

test("approved paid decision is reflected in employee monthly usage", async (t) => {
  setup(t);
  await decide();
  const usage = await getMyMonthlyUsage({ employeeId, query: { year: "2026" } });
  assert.equal(usage.months[0].paidApprovedDays, 1);
  assert.equal(usage.totalPaidApprovedDays, 1);
});

test("Admin decision HTTP route returns safe metadata and validates access/body/state", async (t) => {
  const state = setup(t);
  let actor = { id: adminId, role: "admin" };
  const app = express();
  app.use(express.json());
  app.use(withTestActor(() => actor));
  app.use("/api/leave", leaveRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/api/leave/requests`;
  const patch = (body, id = requestId) => fetch(`${base}/${id}/decision`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  for (const body of [{ decision: "cancelled" }, { decision: "approved", decidedBy: employeeId }, { decision: "approved", days: 0 }]) {
    const invalid = await patch(body);
    assert.equal(invalid.status, 400);
    await invalid.arrayBuffer();
  }
  const invalidId = await patch({ decision: "approved" }, "invalid");
  assert.equal(invalidId.status, 400);
  await invalidId.arrayBuffer();
  const missing = await patch({ decision: "approved" }, "500000000000000000000099");
  assert.equal(missing.status, 404);
  await missing.arrayBuffer();

  const approved = await patch({ decision: "approved", remark: "  Reviewed  " });
  assert.equal(approved.status, 200);
  const body = await approved.json();
  assert.equal(body.success, true);
  assert.equal(body.data.status, "approved");
  assert.equal(body.data.decidedBy, adminId);
  assert.equal(body.data.remark, "Reviewed");
  assert.ok(!Number.isNaN(Date.parse(body.data.decidedAt)));
  assert.deepEqual(Object.keys(body.data).sort(), ["_id", "status", "decidedBy", "decidedAt", "remark", "updatedAt"].sort());
  const repeated = await patch({ decision: "rejected" });
  assert.equal(repeated.status, 409);
  await repeated.arrayBuffer();

  actor = { id: employeeId, role: "employee" };
  const employee = await patch({ decision: "approved" });
  assert.equal(employee.status, 403);
  await employee.arrayBuffer();
  actor = undefined;
  const anonymous = await patch({ decision: "approved" });
  assert.equal(anonymous.status, 401);
  await anonymous.arrayBuffer();
  actor = { id: adminId, role: "admin" };
  state.actor = { role: "employee", status: "active" };
  const staleRole = await patch({ decision: "approved" });
  assert.equal(staleRole.status, 403);
  await staleRole.arrayBuffer();

  state.actor = { role: "admin", status: "active" };
  state.requests[0].status = "pending";
  const rejected = await patch({ decision: "rejected" });
  assert.equal(rejected.status, 200);
  assert.equal((await rejected.json()).data.remark, null);
  state.requests[0].status = "pending";
  t.mock.method(mongoose.connection, "transaction", async () => { throw new Error("Private database failure"); });
  const failed = await patch({ decision: "approved" });
  assert.equal(failed.status, 500);
  assert.ok(!JSON.stringify(await failed.json()).includes("Private database failure"));
});
