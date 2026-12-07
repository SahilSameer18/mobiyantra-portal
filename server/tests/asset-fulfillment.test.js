import "./helpers/auth.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import mongoose from "mongoose";
import { Asset } from "../src/modules/assets/asset.model.js";
import { AssetAssignment } from "../src/modules/assets/asset-assignment.model.js";
import { AssetRequest } from "../src/modules/assets/asset-request.model.js";
import { AssetCategory } from "../src/modules/assets/asset-category.model.js";
import { Employee } from "../src/modules/employees/employee.model.js";
import { AuthSession } from "../src/modules/auth/auth.model.js";
import { issueSessionTokens } from "../src/modules/auth/auth.session.js";
import { parseAssetRequestCompletion } from "../src/modules/assets/asset.validation.js";
import { completeAssetRequest, listOwnAssetRequests } from "../src/modules/assets/asset.service.js";
import app from "../src/app.js";

const actorId = "100000000000000000000001";
const employeeId = "100000000000000000000002";
const requestId = "700000000000000000000001";
const assetId = "900000000000000000000001";
const categoryId = "800000000000000000000001";
const actor = { _id: actorId, fullName: "QA Admin", role: "admin", status: "active", passwordVersion: 0 };
const employee = { _id: employeeId, fullName: "QA Employee", role: "employee", status: "active" };
const category = { _id: categoryId, name: "Monitor", isActive: false };
const request = { _id: requestId, employeeId, categoryId, type: "new", status: "approved", description: "For reports",
  decidedBy: actorId, decidedAt: new Date("2026-12-03T09:00:00Z"), remark: "Approved for reports", __v: 8 };
const session = { testSession: true };
const status = expected => error => error.statusCode === expected;
const duplicate = () => Object.assign(new Error("Private index error"), { code: 11000 });

function query(value) {
  const result = Promise.resolve(value);
  for (const method of ["select", "sort", "skip", "limit"]) result[method] = () => result;
  result.session = value => { assert.equal(value, session); return result; };
  result.lean = () => result;
  return result;
}

function setup(t) {
  t.mock.method(Employee, "findById", () => query(actor));
  t.mock.method(Asset, "init", async () => {});
  t.mock.method(AssetAssignment, "init", async () => {});
  t.mock.method(AssetRequest, "init", async () => {});
  const transaction = t.mock.method(mongoose.connection, "transaction", async callback => callback(session));
  const read = t.mock.method(AssetRequest, "findById", id => { assert.equal(id, requestId); return query(request); });
  const guard = t.mock.method(Employee, "findOneAndUpdate", (filter, update, options) => {
    assert.deepEqual(filter, { _id: employeeId });
    assert.deepEqual(update, { $inc: { __v: 1 } });
    assert.equal(options.session, session); return query(employee);
  });
  const claim = t.mock.method(Asset, "findOneAndUpdate", (filter, update, options) => {
    assert.deepEqual(filter, { _id: assetId, currentAssignmentId: null, categoryId });
    assert.equal(options.session, session);
    return query({ _id: assetId, categoryId, assetTag: "AST-000001", name: "Monitor", ...update.$set });
  });
  const create = t.mock.method(AssetAssignment, "create", async (records, options) => {
    assert.equal(options.session, session); return records;
  });
  t.mock.method(AssetCategory, "findById", () => query(category));
  const finish = t.mock.method(AssetRequest, "findOneAndUpdate", (filter, update, options) => {
    assert.deepEqual(filter, { _id: requestId, type: "new", status: "approved" });
    assert.equal(options.session, session);
    assert.equal(options.runValidators, true); return query({ ...request, ...update.$set });
  });
  return { transaction, read, guard, claim, create, finish };
}

test("completion accepts only one valid asset ID and model fields default to null", () => {
  assert.deepEqual(parseAssetRequestCompletion({ assetId }), { assetId });
  for (const body of [{}, { assetId: "bad" }, { assetId: null }, { assetId: [assetId] },
    { assetId, employeeId }, { assetId, status: "completed" }, { assetId, completedBy: actorId },
    { assetId, completedAt: "2026-01-01" }, { assetId, remark: "Test" }]) {
    assert.throws(() => parseAssetRequestCompletion(body), status(400));
  }
  const record = new AssetRequest(request);
  for (const key of ["assetId", "assignmentId", "completedBy", "completedAt"]) assert.equal(record[key], null);
});

test("fulfillment links the exact issued assignment and keeps original request/approval metadata", async t => {
  const { transaction, create, finish } = setup(t);
  const result = await completeAssetRequest({ actorId, requestId, input: { assetId } });
  const assignment = create.mock.calls[0].arguments[0][0];
  const fields = finish.mock.calls[0].arguments[1].$set;
  assert.equal(result.status, "completed");
  assert.equal(result.assetId, assetId);
  assert.equal(String(result.assignmentId), String(assignment._id));
  assert.equal(result.employeeId, employeeId);
  assert.equal(result.description, request.description);
  assert.equal(result.remark, request.remark);
  assert.equal(result.decidedAt, request.decidedAt);
  assert.equal(result.completedBy, actorId);
  assert.equal(result.completedAt, assignment.assignedAt);
  assert.equal(assignment.employeeId, employeeId);
  assert.equal(assignment.assignedBy, actorId);
  assert.equal(fields.assetId, assignment.assetId);
  assert.equal(result.category.isActive, false);
  assert.equal(transaction.mock.callCount(), 1);
  assert.ok(!Object.hasOwn(result, "__v"));
});

test("missing, non-Approved and unimplemented request types do not claim equipment", async t => {
  const { read, claim } = setup(t);
  read.mock.mockImplementation(() => query(null));
  await assert.rejects(completeAssetRequest({ actorId, requestId, input: { assetId } }), status(404));
  for (const change of [{ status: "pending" }, { status: "rejected" }, { status: "cancelled" },
    { status: "completed" }, { type: "unknown" }]) {
    read.mock.mockImplementation(() => query({ ...request, ...change }));
    await assert.rejects(completeAssetRequest({ actorId, requestId, input: { assetId } }), status(409));
  }
  assert.equal(claim.mock.callCount(), 0);
});

test("missing or inactive requester cannot be replaced with another recipient", async t => {
  const { guard, claim } = setup(t);
  for (const [record, expected] of [[null, 404], [{ ...employee, status: "disabled" }, 403],
    [{ ...employee, status: "pending" }, 403], [{ ...employee, role: "admin" }, 403]]) {
    guard.mock.mockImplementation(() => query(record));
    await assert.rejects(completeAssetRequest({ actorId, requestId, input: { assetId } }), status(expected));
  }
  assert.equal(claim.mock.callCount(), 0);
});

test("missing, held or wrong-category assets fail the conditional claim without an assignment", async t => {
  const { claim, create } = setup(t);
  claim.mock.mockImplementation(() => query(null));
  const exists = t.mock.method(Asset, "exists", () => query(null));
  await assert.rejects(completeAssetRequest({ actorId, requestId, input: { assetId } }), status(404));
  exists.mock.mockImplementation(() => query({ _id: assetId }));
  await assert.rejects(completeAssetRequest({ actorId, requestId, input: { assetId } }), status(409));
  assert.equal(create.mock.callCount(), 0);
});

test("repeat completion cannot create another assignment or overwrite completion metadata", async t => {
  const { read, create } = setup(t);
  const result = await completeAssetRequest({ actorId, requestId, input: { assetId } });
  read.mock.mockImplementation(() => query(result));
  await assert.rejects(completeAssetRequest({ actorId, requestId, input: { assetId } }), status(409));
  assert.equal(create.mock.callCount(), 1);
});

test("failed conditional completion and write errors escape the transaction for rollback", async t => {
  const { finish, create } = setup(t);
  finish.mock.mockImplementation(() => query(null));
  await assert.rejects(completeAssetRequest({ actorId, requestId, input: { assetId } }), status(409));
  assert.equal(create.mock.callCount(), 1);
  const failure = new Error("Controlled final write failure");
  finish.mock.mockImplementation(() => { throw failure; });
  let aborted = false;
  t.mock.method(mongoose.connection, "transaction", async callback => {
    try { return await callback(session); } catch (error) { aborted = true; throw error; }
  });
  await assert.rejects(completeAssetRequest({ actorId, requestId, input: { assetId } }), error => error === failure);
  assert.equal(aborted, true); // Actual persistence rollback is verified separately against MongoDB.
});

test("index errors stop completion before a transaction and open-assignment conflicts map safely", async t => {
  const { transaction, create } = setup(t);
  t.mock.method(AssetRequest, "init", async () => { throw duplicate(); });
  await assert.rejects(completeAssetRequest({ actorId, requestId, input: { assetId } }), status(503));
  assert.equal(transaction.mock.callCount(), 0);
  t.mock.method(AssetRequest, "init", async () => {});
  create.mock.mockImplementation(async () => { throw duplicate(); });
  await assert.rejects(completeAssetRequest({ actorId, requestId, input: { assetId } }), status(409));
});

test("completion checks stored Admin permission/IDs and validates the body using the stored type", async t => {
  const { transaction } = setup(t);
  for (const [record, expected] of [[null, 404], [employee, 403], [{ ...actor, status: "disabled" }, 403]]) {
    t.mock.method(Employee, "findById", () => query(record));
    await assert.rejects(completeAssetRequest({ actorId, requestId, input: { assetId } }), status(expected));
  }
  t.mock.method(Employee, "findById", () => query(actor));
  await assert.rejects(completeAssetRequest({ actorId, requestId: "bad", input: { assetId } }), status(400));
  await assert.rejects(completeAssetRequest({ actorId, requestId, input: { assetId, employeeId } }), status(400));
  assert.equal(transaction.mock.callCount(), 1);
});

test("request history returns stored completion links without resolving the asset's current holder", async t => {
  setup(t);
  t.mock.method(Employee, "findById", () => query(employee));
  const completed = { ...request, status: "completed", assetId, assignmentId: requestId, completedBy: actorId, completedAt: new Date() };
  t.mock.method(AssetRequest, "find", () => query([completed]));
  t.mock.method(AssetRequest, "countDocuments", async () => 1);
  t.mock.method(AssetCategory, "find", () => query([category]));
  t.mock.method(Asset, "find", () => { throw new Error("History links must not be rebuilt from current inventory"); });
  const history = (await listOwnAssetRequests({ actorId: employeeId })).items[0];
  assert.equal(history.assetId, assetId);
  assert.equal(history.assignmentId, requestId);
  assert.equal(history.completedBy, actorId);
});

test("completion route enforces real JWT cookies, Admin role, origin and safe response", async t => {
  setup(t);
  const current = { ...actor };
  t.mock.method(Employee, "findById", () => query(current));
  const authSession = { _id: requestId, employeeId: actorId, passwordVersion: 0, expiresAt: new Date(Date.now() + 60_000) };
  const cookie = `hrms_session=${issueSessionTokens(authSession, 0).accessToken}`;
  t.mock.method(AuthSession, "findOne", () => query(authSession));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, "listening");
  async function check(body, expected, headers = { Cookie: cookie, Origin: "http://localhost:5173" }) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/assets/requests/${requestId}/complete`, {
      method: "PATCH", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(response.status, expected);
    assert.equal(response.headers.get("cache-control"), "no-store"); return response.json();
  }
  assert.equal((await check({ assetId }, 200)).data.status, "completed");
  await check({ assetId }, 401, {});
  await check({ assetId }, 403, { Cookie: cookie, Origin: "https://wrong.example" });
  await check({ assetId, employeeId }, 400);
  current.role = "employee"; await check({ assetId }, 403);
  current.role = "admin"; current.status = "disabled"; await check({ assetId }, 403);
});
