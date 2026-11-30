import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { Employee } from "../src/modules/employees/employee.model.js";
import { Leave } from "../src/modules/leave/leave.model.js";
import { leaveRouter } from "../src/modules/leave/leave.routes.js";
import { errorHandler } from "../src/middlewares/errorHandler.js";
import { getTodayIST } from "../src/utils/dates.js";

test("balance route uses server identity and rejects missing identity/Admin self-service", async (t) => {
  const employeeId = "100000000000000000000001";
  let actor;
  let requestedId;
  t.mock.method(Employee, "findById", (id) => {
    requestedId = id;
    return { select: async () => ({ joinDate: getTodayIST(), status: "active", role: "employee" }) };
  });
  t.mock.method(Leave, "find", () => ({ select: async () => [] }));

  // This identity fixture exists only in tests; it is not JWT authentication.
  const app = express();
  app.use((req, res, next) => { req.user = actor; next(); });
  app.use("/api/leave", leaveRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/api/leave/balance/me`;

  const missing = await fetch(url);
  assert.equal(missing.status, 401);
  assert.equal((await missing.json()).success, false);
  assert.equal(requestedId, undefined);

  actor = { id: employeeId, role: "employee" };
  const response = await fetch(`${url}?employeeId=100000000000000000000002`);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(result.message, "Leave balance retrieved");
  assert.equal(result.data.paidAvailableDays, 1);
  assert.equal(requestedId, employeeId);

  actor = { id: employeeId, role: "admin" };
  const denied = await fetch(url);
  assert.equal(denied.status, 403);
  await denied.arrayBuffer();
});

test("My Requests route returns the list envelope and rejects identity overrides", async (t) => {
  const employeeId = "100000000000000000000001";
  let actor = { id: employeeId, role: "employee" };
  t.mock.method(Employee, "findById", (id) => {
    assert.equal(id, employeeId);
    return { select: async () => ({ role: "employee", status: "active" }) };
  });
  t.mock.method(Leave, "aggregate", async (pipeline) => {
    assert.equal(pipeline[0].$match.employeeId.toString(), employeeId);
    return [{ items: [], statusCounts: [] }];
  });

  // Reuse a test-only identity fixture, not a separately running test server.
  const app = express();
  app.use((req, res, next) => { req.user = actor; next(); });
  app.use("/api/leave", leaveRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/api/leave/requests/me`;

  const response = await fetch(url);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.deepEqual(result.data, []);
  assert.equal(result.counts.total, 0);
  assert.equal(result.pagination.limit, 20);

  const forged = await fetch(`${url}?employeeId=100000000000000000000002`);
  assert.equal(forged.status, 400);
  await forged.arrayBuffer();
  actor = undefined;
  const missing = await fetch(url);
  assert.equal(missing.status, 401);
  await missing.arrayBuffer();
});

test("request details allow only the current owner, with invalid/missing/other IDs handled safely", async (t) => {
  const ownerId = "100000000000000000000001";
  const otherId = "100000000000000000000002";
  const requestId = "500000000000000000000001";
  let actor = { id: ownerId, role: "employee" };
  t.mock.method(Employee, "findById", () => ({ select: async () => ({ role: "employee", status: "active" }) }));
  t.mock.method(Leave, "findOne", (filter) => ({
    select: () => ({ lean: async () => filter.employeeId === ownerId && filter._id === requestId
      ? { _id: requestId, type: "paid", startDate: "2026-12-03", endDate: "2026-12-04", days: 2, reason: "Example", status: "approved", remark: "Approved", decidedAt: new Date("2026-11-30T05:00:00.000Z") }
      : null }),
  }));
  const app = express();
  app.use((req, res, next) => { req.user = actor; next(); });
  app.use("/api/leave", leaveRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/api/leave/requests`;

  const own = await fetch(`${url}/${requestId}`);
  assert.equal(own.status, 200);
  const result = await own.json();
  assert.equal(result.data._id, requestId);
  assert.equal(result.data.decidedAt, "2026-11-30T05:00:00.000Z");

  const invalid = await fetch(`${url}/invalid`);
  assert.equal(invalid.status, 400);
  await invalid.arrayBuffer();
  const missing = await fetch(`${url}/500000000000000000000002`);
  assert.equal(missing.status, 404);
  const missingBody = await missing.json();

  actor = { id: otherId, role: "employee" };
  const other = await fetch(`${url}/${requestId}?employeeId=${ownerId}`);
  assert.equal(other.status, 404);
  assert.deepEqual(await other.json(), missingBody);
  actor = { id: ownerId, role: "admin" };
  const admin = await fetch(`${url}/${requestId}`);
  assert.equal(admin.status, 403);
  await admin.arrayBuffer();
  actor = undefined;
  const anonymous = await fetch(`${url}/${requestId}`);
  assert.equal(anonymous.status, 401);
  await anonymous.arrayBuffer();
});
