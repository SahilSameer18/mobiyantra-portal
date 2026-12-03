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
  createAssignedAssetRequest, completeAssetRequest, listOwnAssetRequests, listAssetRequests, cancelAssetRequest, decideAssetRequest,
} from "../src/modules/assets/asset.service.js";
import app from "../src/app.js";

const employeeId = "100000000000000000000001";
const adminId = "100000000000000000000002";
const assetId = "900000000000000000000001";
const categoryId = "800000000000000000000001";
const assignmentId = "600000000000000000000001";
const requestId = "700000000000000000000001";
const employee = { _id: employeeId, fullName: "QA Employee", role: "employee", status: "active", passwordVersion: 0 };
const admin = { ...employee, _id: adminId, role: "admin" };
const category = { _id: categoryId, name: "Laptop", isActive: false };
const asset = { _id: assetId, assetTag: "AST-000001", name: "Laptop", categoryId, currentAssignmentId: assignmentId };
const assignment = { _id: assignmentId, assetId, employeeId, returnedAt: null };
const input = { type: "repair", description: " Keyboard stops responding. " };
const row = { _id: requestId, employeeId, type: "repair", description: input.description.trim(), categoryId,
  assetId, assignmentId, status: "pending", decidedBy: adminId, decidedAt: new Date("2026-12-03T10:00:00Z"), __v: 4 };
const session = { testSession: true };
const status = code => error => error.statusCode === code;
const duplicate = () => Object.assign(new Error("Private index error"), { code: 11000 });

function query(value) {
  const result = Promise.resolve(value);
  for (const method of ["select", "sort", "skip", "limit"]) result[method] = () => result;
  result.session = value => { assert.equal(value, session); return result; };
  result.lean = () => result;
  return result;
}

function setup(t, actor = employee) {
  t.mock.method(Employee, "findById", () => query(actor));
  t.mock.method(AssetRequest, "findOne", () => query(row));
  t.mock.method(Employee, "findOneAndUpdate", (filter, update, options) => {
    assert.deepEqual(filter, { _id: employeeId });
    assert.deepEqual(update, { $inc: { __v: 1 } });
    assert.equal(options.session, session); return query(employee);
  });
  for (const model of [Asset, AssetAssignment, AssetRequest]) t.mock.method(model, "init", async () => {});
  const transaction = t.mock.method(mongoose.connection, "transaction", async callback => callback(session));
  const guard = t.mock.method(Asset, "findOneAndUpdate", (filter, update, options) => {
    assert.equal(filter._id, assetId);
    assert.deepEqual(update, { $inc: { __v: 1 } });
    assert.equal(options.session, session); return query(asset);
  });
  const assignmentRead = t.mock.method(AssetAssignment, "findById", id => {
    assert.equal(id, assignmentId); return query(assignment);
  });
  t.mock.method(AssetCategory, "findById", () => query(category));
  const create = t.mock.method(AssetRequest, "create", async (records, options) => {
    assert.equal(options.session, session); return records.map(record => ({ ...row, ...record }));
  });
  t.mock.method(AssetRequest, "findById", () => query({ ...row, status: "approved" }));
  const finish = t.mock.method(AssetRequest, "findOneAndUpdate", (filter, update, options) => {
    if (update.$set.status === "completed") assert.equal(options.session, session);
    return query({ ...row, ...update.$set });
  });
  return { transaction, guard, assignmentRead, create, finish };
}

test("repair input and stored-type completion validation reject forged references, uploads and return", () => {
  assert.equal(parseAssignedAssetRequestInput(input).description, input.description.trim());
  assert.equal(parseAssignedAssetRequestInput({ ...input, description: "x".repeat(1000) }).description.length, 1000);
  for (const changes of [{ type: "unknown" }, { type: "new" }, { description: " " }, { description: "x".repeat(1001) },
    { assetId }, { assignmentId }, { employeeId }, { categoryId }, { status: "approved" }, { photos: [] }]) {
    assert.throws(() => parseAssignedAssetRequestInput({ ...input, ...changes }), status(400));
  }
  assert.deepEqual(parseAssetRequestCompletion(undefined, "repair"), {});
  assert.deepEqual(parseAssetRequestCompletion({}, "repair"), {});
  for (const body of [{ assetId }, { employeeId }, { received: true }, null, []]) {
    assert.throws(() => parseAssetRequestCompletion(body, "repair"), status(400));
  }
  assert.throws(() => parseAssetRequestCompletion({}, "new"), status(400));
  assert.equal(parseAssetRequestQuery({ type: "repair" }).type, "repair");
  assert.equal(parseAssetRequestQuery({ type: "return" }).type, "return");
});

test("repair model requires captured references while new requests remain nullable and index scopes differ", async () => {
  await new AssetRequest({ ...row }).validate();
  for (const key of ["assetId", "assignmentId"]) {
    await assert.rejects(new AssetRequest({ ...row, [key]: null }).validate());
  }
  await new AssetRequest({ ...row, type: "new", assetId: null, assignmentId: null }).validate();
  await new AssetRequest({ ...row, type: "return" }).validate();
  const indexes = AssetRequest.schema.indexes();
  const service = indexes.find(([, options]) => options.name === "one_open_service_request_per_asset");
  assert.deepEqual(service[0], { assetId: 1 });
  assert.deepEqual(service[1].partialFilterExpression, {
    type: { $in: ["repair", "return"] }, status: { $in: ["pending", "approved"] },
  });
  assert.equal(indexes.find(([, options]) => options.name === "one_open_new_request_per_employee_category")[1].partialFilterExpression.type, "new");
});

test("repair submission captures current owner, category and assignment without issuing anything", async t => {
  const { guard, create } = setup(t);
  t.mock.method(AssetAssignment, "create", () => { throw new Error("A repair must not issue another assignment"); });
  const result = await createAssignedAssetRequest({ actorId: employeeId, assetId, input });
  assert.deepEqual(guard.mock.calls[0].arguments[0], { _id: assetId, currentAssignmentId: { $ne: null } });
  assert.deepEqual(create.mock.calls[0].arguments[0], [{ type: "repair", description: input.description.trim(),
    employeeId, assetId, assignmentId, categoryId, status: "pending" }]);
  assert.equal(result.category.isActive, false);
  assert.equal(result.assignmentId, assignmentId);
  assert.equal(result.completedAt, null);
  assert.ok(!Object.hasOwn(result, "__v"));
});

test("unassigned, foreign and inconsistent ownership fail without storing a repair", async t => {
  const { guard, assignmentRead, create } = setup(t);
  guard.mock.mockImplementation(() => query(null));
  await assert.rejects(createAssignedAssetRequest({ actorId: employeeId, assetId, input }), status(404));
  guard.mock.mockImplementation(() => query(asset));
  for (const [record, expected] of [[null, 409], [{ ...assignment, employeeId: adminId }, 404],
    [{ ...assignment, assetId: categoryId }, 409], [{ ...assignment, returnedAt: new Date() }, 409]]) {
    assignmentRead.mock.mockImplementation(() => query(record));
    await assert.rejects(createAssignedAssetRequest({ actorId: employeeId, assetId, input }), status(expected));
  }
  assert.equal(create.mock.callCount(), 0);
});

test("repair submission denies stored ineligible accounts, invalid IDs and unusable indexes", async t => {
  const { transaction } = setup(t);
  for (const [record, expected] of [[null, 404], [admin, 403], [{ ...employee, status: "disabled" }, 403]]) {
    t.mock.method(Employee, "findById", () => query(record));
    await assert.rejects(createAssignedAssetRequest({ actorId: employeeId, assetId, input }), status(expected));
  }
  t.mock.method(Employee, "findById", () => query(employee));
  await assert.rejects(createAssignedAssetRequest({ actorId: employeeId, assetId: "bad", input }), status(400));
  t.mock.method(AssetRequest, "init", async () => { throw duplicate(); });
  await assert.rejects(createAssignedAssetRequest({ actorId: employeeId, assetId, input }), status(503));
  assert.equal(transaction.mock.callCount(), 0);
});

test("duplicate repair inserts map to conflicts and write failures escape for rollback", async t => {
  const { create } = setup(t);
  create.mock.mockImplementation(async () => { throw duplicate(); });
  await assert.rejects(createAssignedAssetRequest({ actorId: employeeId, assetId, input }), status(409));
  const failure = new Error("Controlled repair insertion failure");
  create.mock.mockImplementation(async () => { throw failure; });
  await assert.rejects(createAssignedAssetRequest({ actorId: employeeId, assetId, input }), error => error === failure);
});

test("default own/Admin lists include new and repair, with explicit type filters preserved", async t => {
  setup(t);
  const rows = [{ ...row, type: "new", assetId: null, assignmentId: null }, row];
  const find = t.mock.method(AssetRequest, "find", filter => {
    assert.deepEqual(filter.type, { $in: ["new", "repair", "return"] }); return query(rows);
  });
  t.mock.method(AssetRequest, "countDocuments", async () => 2);
  t.mock.method(AssetCategory, "find", () => query([category]));
  t.mock.method(Employee, "find", () => query([employee]));
  assert.deepEqual((await listOwnAssetRequests({ actorId: employeeId })).items.map(v => v.type), ["new", "repair"]);
  t.mock.method(Employee, "findById", () => query(admin));
  assert.equal((await listAssetRequests({ actorId: adminId })).items.length, 2);
  for (const type of ["new", "repair"]) {
    find.mock.mockImplementation(filter => { assert.equal(filter.type, type); return query(rows.filter(v => v.type === type)); });
    assert.equal((await listAssetRequests({ actorId: adminId, query: { type } })).items[0].type, type);
  }
});

test("shared cancellation and decisions support repair while keeping ownership and Pending checks", async t => {
  const { finish } = setup(t);
  finish.mock.mockImplementation((filter, update) => {
    assert.deepEqual(filter.type, { $in: ["new", "repair", "return"] });
    assert.equal(filter.status, "pending");
    if (update.$set.status === "cancelled") assert.equal(filter.employeeId, employeeId);
    return query({ ...row, ...update.$set });
  });
  assert.equal((await cancelAssetRequest({ actorId: employeeId, requestId })).type, "repair");
  t.mock.method(Employee, "findById", () => query(admin));
  assert.equal((await decideAssetRequest({ actorId: adminId, requestId, input: { decision: "approved" } })).type, "repair");
  await assert.rejects(decideAssetRequest({ actorId: adminId, requestId, input: { decision: "rejected" } }), status(400));
});

test("repair completion preserves captured references/approval and never closes or creates an assignment", async t => {
  const { guard, finish, create } = setup(t, admin);
  t.mock.method(AssetAssignment, "create", () => { throw new Error("Repair must preserve the current assignment"); });
  t.mock.method(AssetAssignment, "findOneAndUpdate", () => { throw new Error("Repair must not close the current assignment"); });
  const result = await completeAssetRequest({ actorId: adminId, requestId });
  assert.deepEqual(guard.mock.calls[0].arguments[0], { _id: assetId, currentAssignmentId: assignmentId });
  const [filter, update] = finish.mock.calls[0].arguments;
  assert.deepEqual(filter, { _id: requestId, type: "repair", status: "approved" });
  assert.deepEqual(Object.keys(update.$set).sort(), ["completedAt", "completedBy", "status"]);
  assert.equal(result.status, "completed");
  assert.equal(result.assetId, assetId);
  assert.equal(result.assignmentId, assignmentId);
  assert.equal(result.decidedAt, row.decidedAt);
  assert.equal(result.completedBy, adminId);
  assert.ok(result.completedAt instanceof Date);
  assert.equal(create.mock.callCount(), 0);
});

test("repair completion rejects missing, stale, closed or differently owned captured assignments", async t => {
  const { guard, assignmentRead } = setup(t, admin);
  t.mock.method(AssetRequest, "findById", () => query({ ...row, status: "approved", assignmentId: undefined }));
  await assert.rejects(completeAssetRequest({ actorId: adminId, requestId }), status(409));
  assert.equal(guard.mock.callCount(), 0);
  t.mock.method(AssetRequest, "findById", () => query({ ...row, status: "approved" }));
  guard.mock.mockImplementation(() => query(null));
  await assert.rejects(completeAssetRequest({ actorId: adminId, requestId }), status(409));
  guard.mock.mockImplementation(() => query(asset));
  for (const record of [null, { ...assignment, employeeId: adminId }, { ...assignment, returnedAt: new Date() }]) {
    assignmentRead.mock.mockImplementation(() => query(record));
    await assert.rejects(completeAssetRequest({ actorId: adminId, requestId }), status(409));
  }
});

test("repair completion uses the stored type for strict bodies and propagates final-write failure", async t => {
  const { guard, finish } = setup(t, admin);
  await assert.rejects(completeAssetRequest({ actorId: adminId, requestId, input: { assetId } }), status(400));
  assert.equal(guard.mock.callCount(), 0);
  const failure = new Error("Controlled completion failure");
  finish.mock.mockImplementation(() => { throw failure; });
  await assert.rejects(completeAssetRequest({ actorId: adminId, requestId, input: {} }), error => error === failure);
});

test("repair submission/completion routes use real JWT access, origin protection and stored-type bodies", async t => {
  setup(t);
  const current = { ...employee };
  t.mock.method(Employee, "findById", () => query(current));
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
    assert.equal(response.status, expected);
    assert.equal(response.headers.get("cache-control"), "no-store"); return response.json();
  }
  assert.equal((await check(`/${assetId}/requests`, "POST", input, 201)).data.type, "repair");
  await check(`/${assetId}/requests`, "POST", input, 401, {});
  await check(`/${assetId}/requests`, "POST", input, 403, { Cookie: cookie, Origin: "https://wrong.example" });
  await check(`/${assetId}/requests`, "POST", { ...input, type: "unknown" }, 400);
  await check(`/requests/${requestId}/complete`, "PATCH", {}, 403);
  current.role = "admin";
  await check(`/${assetId}/requests`, "POST", input, 403);
  assert.equal((await check(`/requests/${requestId}/complete`, "PATCH", {}, 200)).data.status, "completed");
  await check(`/requests/${requestId}/complete`, "PATCH", { assetId }, 400);
  current.status = "disabled";
  await check(`/requests/${requestId}/complete`, "PATCH", {}, 403);
});
