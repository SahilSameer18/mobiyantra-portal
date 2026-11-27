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
