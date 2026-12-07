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
import { parseAssignedAssetRequestInput, parseAssetRequestCompletion, parseAssetRequestQuery } from "../src/modules/assets/asset.validation.js";
import {
  createAssignedAssetRequest, completeAssetRequest, cancelAssetRequest, decideAssetRequest, listOwnAssetRequests, listAssetRequests,
} from "../src/modules/assets/asset.service.js";
import app from "../src/app.js";

const employeeId = "100000000000000000000001", adminId = "100000000000000000000002";
const assetId = "900000000000000000000001", categoryId = "800000000000000000000001";
const assignmentId = "600000000000000000000001", requestId = "700000000000000000000001";
const employee = { _id: employeeId, fullName: "QA Employee", role: "employee", status: "active", passwordVersion: 0 };
const admin = { ...employee, _id: adminId, role: "admin" };
const category = { _id: categoryId, name: "Monitor", isActive: false };
const asset = { _id: assetId, categoryId, name: "Monitor", assetTag: "AST-000001", currentAssignmentId: assignmentId };
const assignment = { _id: assignmentId, assetId, employeeId, returnedAt: null };
const input = { type: "return", description: " I no longer need this monitor. " };
const row = { _id: requestId, type: "return", employeeId, categoryId, assetId, assignmentId,
  status: "approved", description: input.description.trim(), decidedBy: adminId,
  decidedAt: new Date("2026-12-03T10:00:00Z"), __v: 3 };
const session = { testSession: true };
const status = code => error => error.statusCode === code;

function query(value) {
  const result = Promise.resolve(value);
  for (const method of ["select", "sort", "skip", "limit"]) result[method] = () => result;
  result.session = value => { assert.equal(value, session); return result; };
  result.lean = () => result; return result;
}

function setup(t, actor = admin) {
  t.mock.method(Employee, "findById", () => query(actor));
  t.mock.method(AssetRequest, "findOne", () => query(row));
  const employeeGuard = t.mock.method(Employee, "findOneAndUpdate", (filter, update, options) => {
    assert.deepEqual(filter, { _id: employeeId }); assert.equal(options.session, session); return query(employee);
  });
  for (const model of [Asset, AssetAssignment, AssetRequest]) t.mock.method(model, "init", async () => {});
  const transaction = t.mock.method(mongoose.connection, "transaction", async callback => callback(session));
  const read = t.mock.method(AssetRequest, "findById", () => query(row));
  t.mock.method(AssetAssignment, "findById", () => query(assignment));
  t.mock.method(AssetCategory, "findById", () => query(category));
  const assetWrite = t.mock.method(Asset, "findOneAndUpdate", (filter, update, options) => {
    assert.equal(options.session, session);
    if (update.$inc) return query(asset);
    assert.deepEqual(filter, { _id: assetId, currentAssignmentId: assignmentId });
    assert.deepEqual(update, { $set: { currentAssignmentId: null } }); return query({ _id: assetId });
  });
  const close = t.mock.method(AssetAssignment, "findOneAndUpdate", (filter, update, options) => {
    assert.deepEqual(filter, { _id: assignmentId, assetId, employeeId, returnedAt: null });
    assert.equal(options.session, session); assert.equal(options.runValidators, true);
    return query({ _id: assignmentId });
  });
  const finish = t.mock.method(AssetRequest, "findOneAndUpdate", (filter, update, options) => {
    if (update.$set.status === "completed") {
      assert.deepEqual(filter, { _id: requestId, type: "return", status: "approved" });
      assert.equal(options.session, session);
    }
    return query({ ...row, ...update.$set });
  });
  return { transaction, read, employeeGuard, assetWrite, close, finish };
}

test("return submission and receipt validation require strict fields and literal confirmation", () => {
  assert.equal(parseAssignedAssetRequestInput(input).type, "return");
  assert.equal(parseAssignedAssetRequestInput(input).description, input.description.trim());
  for (const extra of [{ employeeId }, { assignmentId }, { received: true }, { photos: [] }]) {
    assert.throws(() => parseAssignedAssetRequestInput({ ...input, ...extra }), status(400));
  }
  assert.deepEqual(parseAssetRequestCompletion({ received: true }, "return"), { received: true });
  for (const body of [undefined, null, {}, { received: false }, { received: "true" }, { received: 1 },
    { received: true, assetId }, { received: true, completedBy: adminId }, { received: true, returnedAt: "2026-01-01" }]) {
    assert.throws(() => parseAssetRequestCompletion(body, "return"), status(400));
  }
  assert.throws(() => parseAssetRequestCompletion({ received: true }, "repair"), status(400));
  assert.throws(() => parseAssetRequestCompletion({ received: true }, "new"), status(400));
  assert.equal(parseAssetRequestQuery({ type: "return" }).type, "return");
});

test("return model requires captured references without changing new-request defaults or existing slot index", async () => {
  await new AssetRequest(row).validate();
  for (const field of ["assetId", "assignmentId"]) await assert.rejects(new AssetRequest({ ...row, [field]: null }).validate());
  await new AssetRequest({ ...row, type: "new", assetId: null, assignmentId: null }).validate();
  const slot = AssetRequest.schema.indexes().find(([, options]) => options.name === "one_open_service_request_per_asset");
  assert.deepEqual(slot[1].partialFilterExpression.type, { $in: ["repair", "return"] });
});

test("return submission captures the current assignment and does not release equipment", async t => {
  const { assetWrite, close } = setup(t, employee);
  t.mock.method(AssetRequest, "create", async (records, options) => {
    assert.equal(options.session, session);
    assert.deepEqual(records, [{ type: "return", description: input.description.trim(), employeeId,
      assetId, assignmentId, categoryId, status: "pending" }]); return [{ ...row, ...records[0] }];
  });
  const result = await createAssignedAssetRequest({ actorId: employeeId, assetId, input });
  assert.equal(result.status, "pending"); assert.equal(result.assignmentId, assignmentId);
  assert.equal(result.category.isActive, false);
  assert.deepEqual(assetWrite.mock.calls[0].arguments[1], { $inc: { __v: 1 } });
  assert.equal(close.mock.callCount(), 0);
});

test("cancellation, rejection and approval of returns never close the assignment or release its holder", async t => {
  const { close, assetWrite } = setup(t, employee);
  const cancelled = await cancelAssetRequest({ actorId: employeeId, requestId });
  assert.equal(cancelled.type, "return"); assert.equal(cancelled.status, "cancelled");
  t.mock.method(Employee, "findById", () => query(admin));
  for (const input of [{ decision: "approved" }, { decision: "rejected", remark: "Keep using it" }]) {
    assert.equal((await decideAssetRequest({ actorId: adminId, requestId, input })).type, "return");
  }
  assert.equal(close.mock.callCount(), 0); assert.equal(assetWrite.mock.callCount(), 0);
});

test("receipt atomically closes the captured assignment and clears only its reference with matching actor/time", async t => {
  const { close, finish, assetWrite, transaction } = setup(t);
  t.mock.method(AssetAssignment, "create", () => { throw new Error("Receipt must not create another assignment"); });
  const result = await completeAssetRequest({ actorId: adminId, requestId, input: { received: true } });
  const receipt = close.mock.calls[0].arguments[1].$set;
  assert.equal(receipt.returnedBy, adminId); assert.ok(receipt.returnedAt instanceof Date);
  assert.equal(result.completedBy, receipt.returnedBy); assert.equal(result.completedAt, receipt.returnedAt);
  assert.equal(result.assetId, assetId); assert.equal(result.assignmentId, assignmentId);
  assert.equal(result.decidedAt, row.decidedAt); assert.equal(result.description, row.description);
  assert.equal(result.status, "completed"); assert.ok(!Object.hasOwn(result, "__v"));
  assert.equal(finish.mock.callCount(), 1); assert.equal(assetWrite.mock.callCount(), 2);
  assert.equal(transaction.mock.callCount(), 1);
});

test("receipt rejects premature/repeated or stale requests before affecting a newer assignment", async t => {
  const { read, assetWrite, close } = setup(t);
  for (const state of ["pending", "cancelled", "rejected", "completed"]) {
    read.mock.mockImplementation(() => query({ ...row, status: state }));
    await assert.rejects(completeAssetRequest({ actorId: adminId, requestId, input: { received: true } }), status(409));
  }
  assert.equal(assetWrite.mock.callCount(), 0);
  read.mock.mockImplementation(() => query(row));
  assetWrite.mock.mockImplementation(() => query(null));
  await assert.rejects(completeAssetRequest({ actorId: adminId, requestId, input: { received: true } }), status(409));
  assert.equal(close.mock.callCount(), 0);
});

test("receipt conditional-write failures abort the transaction instead of partially completing", async t => {
  const { close, assetWrite, finish } = setup(t);
  close.mock.mockImplementationOnce(() => query(null));
  await assert.rejects(completeAssetRequest({ actorId: adminId, requestId, input: { received: true } }), status(409));
  assert.equal(assetWrite.mock.callCount(), 1);
  assetWrite.mock.mockImplementation((filter, update) => query(update.$set ? null : asset));
  await assert.rejects(completeAssetRequest({ actorId: adminId, requestId, input: { received: true } }), status(409));
  assert.equal(finish.mock.callCount(), 0);
  assetWrite.mock.mockImplementation((filter, update) => query(update.$set ? { _id: assetId } : asset));
  finish.mock.mockImplementation(() => query(null));
  await assert.rejects(completeAssetRequest({ actorId: adminId, requestId, input: { received: true } }), status(409));
  const failure = new Error("Controlled receipt final-write failure");
  finish.mock.mockImplementation(() => { throw failure; });
  await assert.rejects(completeAssetRequest({ actorId: adminId, requestId, input: { received: true } }), error => error === failure);
});

test("default own/Admin history and explicit filters include all three supported types", async t => {
  setup(t, employee);
  const rows = ["new", "repair", "return"].map(type => ({ ...row, type }));
  const find = t.mock.method(AssetRequest, "find", filter => {
    assert.deepEqual(filter.type, { $in: ["new", "repair", "return"] }); return query(rows);
  });
  t.mock.method(AssetRequest, "countDocuments", async () => 3);
  t.mock.method(AssetCategory, "find", () => query([category]));
  t.mock.method(Employee, "find", () => query([employee]));
  assert.deepEqual((await listOwnAssetRequests({ actorId: employeeId })).items.map(v => v.type), ["new", "repair", "return"]);
  t.mock.method(Employee, "findById", () => query(admin));
  assert.equal((await listAssetRequests({ actorId: adminId })).items.length, 3);
  find.mock.mockImplementation(filter => { assert.equal(filter.type, "return"); return query([row]); });
  assert.equal((await listAssetRequests({ actorId: adminId, query: { type: "return" } })).items[0].assignmentId, assignmentId);
});

test("return endpoint and receipt enforce real cookies, roles, origin and literal receipt body", async t => {
  setup(t, employee);
  const current = { ...employee };
  t.mock.method(Employee, "findById", () => query(current));
  t.mock.method(AssetRequest, "create", async records => [{ ...row, ...records[0] }]);
  const authSession = { _id: requestId, employeeId, passwordVersion: 0, expiresAt: new Date(Date.now() + 60_000) };
  const cookie = `hrms_session=${issueSessionTokens(authSession, 0).accessToken}`;
  t.mock.method(AuthSession, "findOne", () => query(authSession));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, "listening");
  async function check(path, method, body, expected, headers = { Cookie: cookie, Origin: "http://localhost:5173" }) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/assets${path}`, {
      method, headers: { ...headers, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(response.status, expected); return response.json();
  }
  assert.equal((await check(`/${assetId}/requests`, "POST", input, 201)).message, "Return request created");
  await check(`/${assetId}/requests`, "POST", input, 401, {});
  await check(`/requests/${requestId}/complete`, "PATCH", { received: true }, 403);
  current.role = "admin";
  await check(`/${assetId}/requests`, "POST", input, 403);
  await check(`/requests/${requestId}/complete`, "PATCH", {}, 400);
  await check(`/requests/${requestId}/complete`, "PATCH", { received: "true" }, 400);
  await check(`/requests/${requestId}/complete`, "PATCH", { received: true }, 403, { Cookie: cookie, Origin: "https://wrong.example" });
  assert.equal((await check(`/requests/${requestId}/complete`, "PATCH", { received: true }, 200)).data.status, "completed");
});
