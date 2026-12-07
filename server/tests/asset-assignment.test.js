import "./helpers/auth.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import mongoose from "mongoose";
import { Asset } from "../src/modules/assets/asset.model.js";
import { AssetAssignment } from "../src/modules/assets/asset-assignment.model.js";
import { AssetCategory } from "../src/modules/assets/asset-category.model.js";
import { Employee } from "../src/modules/employees/employee.model.js";
import { AuthSession } from "../src/modules/auth/auth.model.js";
import { issueSessionTokens } from "../src/modules/auth/auth.session.js";
import { parseAssignmentInput, parseAssetQuery, parseOwnAssetQuery } from "../src/modules/assets/asset.validation.js";
import { assignAsset, listOwnAssets, listAssets, updateAsset } from "../src/modules/assets/asset.service.js";
import app from "../src/app.js";

const actorId = "100000000000000000000001";
const employeeId = "100000000000000000000002";
const assetId = "900000000000000000000001";
const categoryId = "800000000000000000000001";
const assignmentId = "700000000000000000000001";
const category = { _id: categoryId, name: "Laptop", isActive: false };
const employee = { _id: employeeId, fullName: "Sam Example", role: "employee", status: "active", privateField: "secret" };
const actor = { _id: actorId, fullName: "Admin Example", role: "admin", status: "active", passwordVersion: 0 };
const asset = { _id: assetId, assetTag: "AST-000001", name: "Laptop", categoryId, serialNumber: null, __v: 3 };
const assignment = { _id: assignmentId, assetId, employeeId, assignedBy: actorId, assignedAt: new Date("2026-12-03T10:00:00Z"), returnedAt: null, __v: 4 };
const session = { testSession: true };
const duplicate = () => Object.assign(new Error("Private index error"), { code: 11000 });
const status = expected => error => error.statusCode === expected;

function query(value) {
  const result = Promise.resolve(value);
  for (const method of ["select", "sort", "skip", "limit", "session"]) result[method] = () => result;
  result.lean = () => result;
  return result;
}

function setup(t) {
  t.mock.method(Employee, "findById", () => query(actor));
  t.mock.method(Employee, "findOneAndUpdate", (filter, update, options) => {
    assert.deepEqual(filter, { _id: employeeId });
    assert.deepEqual(update, { $inc: { __v: 1 } });
    assert.equal(options.session, session);
    return query(employee);
  });
  t.mock.method(Asset, "init", async () => {});
  t.mock.method(AssetAssignment, "init", async () => {});
  const transaction = t.mock.method(mongoose.connection, "transaction", async callback => callback(session));
  const claim = t.mock.method(Asset, "findOneAndUpdate", (filter, update, options) => {
    assert.deepEqual(filter, { _id: assetId, currentAssignmentId: null });
    assert.equal(options.session, session);
    assert.equal(options.runValidators, true);
    return query({ ...asset, ...update.$set });
  });
  const create = t.mock.method(AssetAssignment, "create", async (records, options) => {
    assert.equal(options.session, session);
    return records;
  });
  t.mock.method(AssetCategory, "findById", () => query(category));
  return { claim, create, transaction };
}

test("assignment validation rejects forged fields and incompatible list filters", () => {
  assert.deepEqual(parseAssignmentInput({ employeeId }), { employeeId });
  for (const input of [{}, { employeeId: "bad" }, { employeeId, assignedBy: actorId },
    { employeeId, assignedAt: "2026-01-01" }, { employeeId, returnedAt: null }, { employeeId, status: "assigned" }]) {
    assert.throws(() => parseAssignmentInput(input), status(400));
  }
  assert.equal(parseAssetQuery({ assignmentStatus: "assigned", employeeId }).employeeId, employeeId);
  for (const input of [{ assignmentStatus: "unknown" }, { employeeId: [employeeId] },
    { assignmentStatus: "available", employeeId }]) assert.throws(() => parseAssetQuery(input), status(400));
  assert.deepEqual(parseOwnAssetQuery({ page: "2", limit: "5" }), { page: 2, limit: 5 });
  for (const input of [{ employeeId }, { search: "Sam" }, { page: "0" }, { limit: "101" }]) {
    assert.throws(() => parseOwnAssetQuery(input), status(400));
  }
});

test("assignment model requires identities and defaults to an open retained record", async () => {
  const record = new AssetAssignment({ assetId, employeeId, assignedBy: actorId });
  await record.validate();
  assert.equal(record.returnedAt, null);
  assert.equal(record.returnedBy, null);
  assert.ok(record.assignedAt instanceof Date);
  await assert.rejects(new AssetAssignment({ assetId }).validate());
  assert.ok(AssetAssignment.schema.indexes().some(([fields, options]) => fields.assetId === 1
    && options.unique && options.partialFilterExpression.returnedAt === null));
  assert.equal(new Asset(asset).currentAssignmentId, null);
});

test("assignment atomically claims the item and records server actor/time with safe output", async t => {
  const { claim, create } = setup(t);
  const result = await assignAsset({ actorId, assetId, input: { employeeId } });
  const stored = create.mock.calls[0].arguments[0][0];
  assert.equal(stored.assetId, assetId);
  assert.equal(stored.employeeId, employeeId);
  assert.equal(stored.assignedBy, actorId);
  assert.ok(stored.assignedAt instanceof Date);
  assert.equal(String(result.currentAssignmentId), String(stored._id));
  assert.equal(result.assignmentStatus, "assigned");
  assert.deepEqual(result.assignment.employee, { _id: employeeId, fullName: employee.fullName });
  assert.equal(result.category.isActive, false);
  assert.ok(!JSON.stringify(result).includes("privateField"));
  assert.ok(!Object.hasOwn(result, "__v"));
  assert.equal(claim.mock.callCount(), 1);
});

test("missing and ineligible target employees never claim an asset", async t => {
  const { claim } = setup(t);
  for (const [target, expected] of [[null, 404], [{ ...employee, status: "pending" }, 403],
    [{ ...employee, status: "disabled" }, 403], [{ ...employee, role: "admin" }, 403]]) {
    t.mock.method(Employee, "findOneAndUpdate", () => query(target));
    await assert.rejects(assignAsset({ actorId, assetId, input: { employeeId } }), status(expected));
  }
  assert.equal(claim.mock.callCount(), 0);
});

test("assignment denies wrong actor roles, inactive accounts and malformed input before a transaction", async t => {
  const { transaction } = setup(t);
  for (const [account, expected] of [[null, 404], [{ ...actor, role: "employee" }, 403],
    [{ ...actor, status: "disabled" }, 403]]) {
    t.mock.method(Employee, "findById", () => query(account));
    await assert.rejects(assignAsset({ actorId, assetId, input: { employeeId } }), status(expected));
  }
  t.mock.method(Employee, "findById", () => query(actor));
  await assert.rejects(assignAsset({ actorId, assetId: "bad", input: { employeeId } }), status(400));
  await assert.rejects(assignAsset({ actorId, assetId, input: { employeeId, assignedBy: actorId } }), status(400));
  assert.equal(transaction.mock.callCount(), 0);
});

test("missing or already-held equipment cannot create another assignment", async t => {
  const { create } = setup(t);
  t.mock.method(Asset, "findOneAndUpdate", () => query(null));
  for (const [exists, expected] of [[null, 404], [{ _id: assetId }, 409]]) {
    t.mock.method(Asset, "exists", () => query(exists));
    await assert.rejects(assignAsset({ actorId, assetId, input: { employeeId } }), status(expected));
  }
  assert.equal(create.mock.callCount(), 0);
});

test("assignment index failures stop writes and duplicate open records map to a conflict", async t => {
  const { transaction } = setup(t);
  t.mock.method(AssetAssignment, "init", async () => { throw duplicate(); });
  await assert.rejects(assignAsset({ actorId, assetId, input: { employeeId } }), status(503));
  assert.equal(transaction.mock.callCount(), 0);
  t.mock.method(AssetAssignment, "init", async () => {});
  t.mock.method(AssetAssignment, "create", async () => { throw duplicate(); });
  await assert.rejects(assignAsset({ actorId, assetId, input: { employeeId } }), status(409));
});

test("a failure after claiming equipment escapes the transaction for rollback", async t => {
  const { claim } = setup(t);
  const failure = new Error("Simulated write failure");
  t.mock.method(AssetAssignment, "create", async () => { throw failure; });
  let aborted = false;
  t.mock.method(mongoose.connection, "transaction", async callback => {
    try { return await callback(session); } catch (error) { aborted = true; throw error; }
  });
  await assert.rejects(assignAsset({ actorId, assetId, input: { employeeId } }), error => error === failure);
  assert.equal(claim.mock.callCount(), 1);
  assert.equal(aborted, true); // Actual persistence rollback is checked separately against MongoDB.
});

function setupOwn(t) {
  t.mock.method(Employee, "findById", () => query(employee));
  const find = t.mock.method(AssetAssignment, "find", filter => {
    assert.deepEqual(filter, { employeeId, returnedAt: null });
    const result = query([assignment]);
    result.sort = value => { assert.deepEqual(value, { assignedAt: -1, _id: -1 }); return result; };
    result.skip = value => { assert.equal(value, 0); return result; };
    result.limit = value => { assert.equal(value, 20); return result; };
    return result;
  });
  t.mock.method(AssetAssignment, "countDocuments", async () => 1);
  t.mock.method(Asset, "find", () => query([{ ...asset, currentAssignmentId: assignmentId }]));
  t.mock.method(AssetCategory, "find", () => query([category]));
  return { find };
}

test("own equipment uses authenticated identity and only exposes safe current assignment details", async t => {
  setupOwn(t);
  const result = await listOwnAssets({ actorId: employeeId });
  assert.equal(result.items[0].assetTag, asset.assetTag);
  assert.deepEqual(result.items[0].assignment, { _id: assignmentId, assignedAt: assignment.assignedAt });
  assert.deepEqual(result.pagination, { page: 1, limit: 20, total: 1, totalPages: 1 });
  assert.equal(result.items[0].category.isActive, false);
  assert.ok(!JSON.stringify(result).includes("assignedBy"));
  await assert.rejects(listOwnAssets({ actorId: employeeId, query: { employeeId: actorId } }), status(400));
  t.mock.method(Employee, "findById", () => query(actor));
  await assert.rejects(listOwnAssets({ actorId }), status(403));
});

test("own equipment handles empty pages and refuses inconsistent or wrong assignment references", async t => {
  const { find } = setupOwn(t);
  find.mock.mockImplementation(() => query([]));
  t.mock.method(AssetAssignment, "countDocuments", async () => 0);
  const assetFind = t.mock.method(Asset, "find", () => { throw new Error("No query needed for empty page"); });
  assert.deepEqual((await listOwnAssets({ actorId: employeeId })).items, []);
  assert.equal(assetFind.mock.callCount(), 0);
  find.mock.mockImplementation(() => query([assignment]));
  for (const rows of [[], [{ ...asset, currentAssignmentId: "700000000000000000000099" }]]) {
    assetFind.mock.mockImplementation(() => query(rows));
    await assert.rejects(listOwnAssets({ actorId: employeeId }), status(409));
  }
});

test("Admin list filters current holders, derives state and projects minimal employee identity", async t => {
  setup(t);
  const record = { ...asset, currentAssignmentId: assignmentId };
  const find = t.mock.method(Asset, "find", filter => {
    assert.deepEqual(filter.currentAssignmentId, { $in: [assignmentId] }); return query([record]);
  });
  t.mock.method(Asset, "countDocuments", async () => 1);
  t.mock.method(AssetAssignment, "find", () => query([assignment]));
  t.mock.method(AssetCategory, "find", () => query([category]));
  t.mock.method(Employee, "find", () => query([employee]));
  const result = await listAssets({ actorId, query: { employeeId, assignmentStatus: "assigned" } });
  assert.deepEqual(result.items[0].assignment.employee, { _id: employeeId, fullName: employee.fullName });
  find.mock.mockImplementation(filter => {
    assert.equal(filter.currentAssignmentId, null); return query([{ ...asset }]);
  });
  assert.equal((await listAssets({ actorId, query: { assignmentStatus: "available" } })).items[0].assignmentStatus, "available");
  find.mock.mockImplementation(filter => {
    assert.deepEqual(filter.currentAssignmentId, { $ne: null }); return query([record]);
  });
  assert.equal((await listAssets({ actorId, query: { assignmentStatus: "assigned" } })).items[0].assignmentStatus, "assigned");
});

test("metadata edits preserve current assignment; broken Admin references fail safely", async t => {
  setup(t);
  t.mock.method(Asset, "findByIdAndUpdate", (id, update) => {
    assert.deepEqual(update, { $set: { name: "Corrected" } });
    return query({ ...asset, name: "Corrected", currentAssignmentId: assignmentId });
  });
  const find = t.mock.method(AssetAssignment, "find", () => query([assignment]));
  t.mock.method(Employee, "find", () => query([employee]));
  const updated = await updateAsset({ actorId, assetId, input: { name: "Corrected" } });
  assert.equal(updated.currentAssignmentId, assignmentId);
  assert.equal(updated.assignment.employee._id, employeeId);
  for (const records of [[], [{ ...assignment, assetId: "900000000000000000000099" }]]) {
    find.mock.mockImplementation(() => query(records));
    await assert.rejects(updateAsset({ actorId, assetId, input: { name: "Corrected" } }), status(409));
  }
});

test("main-app assignment and own-list routes enforce signed cookies, roles, origin and privacy", async t => {
  setup(t);
  const currentActor = { ...actor };
  t.mock.method(Employee, "findById", () => query(currentActor));
  t.mock.method(AssetAssignment, "find", () => query([]));
  t.mock.method(AssetAssignment, "countDocuments", async () => 0);
  const authSession = { _id: assignmentId, employeeId: actorId, passwordVersion: 0, expiresAt: new Date(Date.now() + 60_000) };
  const cookie = `hrms_session=${issueSessionTokens(authSession, 0).accessToken}`;
  t.mock.method(AuthSession, "findOne", () => query(authSession));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, "listening");
  const send = (method, path, body, headers = { Cookie: cookie, Origin: "http://localhost:5173" }) => fetch(
    `http://127.0.0.1:${server.address().port}/api/assets${path}`, {
      method, headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  async function check(method, path, body, expected, headers) {
    const response = await send(method, path, body, headers);
    assert.equal(response.status, expected);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return response.json();
  }
  await check("POST", `/${assetId}/assignments`, { employeeId }, 201);
  await check("GET", "/me", null, 403);
  await check("POST", `/${assetId}/assignments`, { employeeId }, 401, {});
  await check("GET", "/me", null, 401, {});
  await check("POST", `/${assetId}/assignments`, { employeeId }, 403, { Cookie: cookie, Origin: "https://wrong.example" });
  currentActor.role = "employee";
  assert.deepEqual((await check("GET", "/me", null, 200)).data, []);
  await check("GET", `/me?employeeId=${employeeId}`, null, 400);
  await check("POST", `/${assetId}/assignments`, { employeeId }, 403);
  currentActor.status = "disabled";
  await check("GET", "/me", null, 403);
});
