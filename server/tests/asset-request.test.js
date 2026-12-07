import "./helpers/auth.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import mongoose from "mongoose";
import { AssetRequest } from "../src/modules/assets/asset-request.model.js";
import { AssetCategory } from "../src/modules/assets/asset-category.model.js";
import { Employee } from "../src/modules/employees/employee.model.js";
import { Asset } from "../src/modules/assets/asset.model.js";
import { AssetAssignment } from "../src/modules/assets/asset-assignment.model.js";
import { AssetTagCounter } from "../src/modules/assets/asset-tag-counter.model.js";
import { AuthSession } from "../src/modules/auth/auth.model.js";
import { issueSessionTokens } from "../src/modules/auth/auth.session.js";
import {
  parseAssetRequestInput, parseAssetRequestQuery, parseAssetRequestDecision, parseAssetRequestCancellation,
} from "../src/modules/assets/asset.validation.js";
import {
  createAssetRequest, listOwnAssetRequests, listAssetRequests, cancelAssetRequest, decideAssetRequest,
} from "../src/modules/assets/asset.service.js";
import app from "../src/app.js";

const employeeId = "100000000000000000000001";
const adminId = "100000000000000000000002";
const requestId = "700000000000000000000001";
const categoryId = "800000000000000000000001";
const employee = { _id: employeeId, role: "employee", status: "active", fullName: "Sam Example", passwordVersion: 0 };
const admin = { ...employee, _id: adminId, role: "admin" };
const category = { _id: categoryId, name: "Monitor", isActive: true };
const input = { categoryId, description: " I need a monitor for reports. " };
const row = { _id: requestId, employeeId, categoryId, type: "new", description: "I need a monitor for reports.",
  status: "pending", createdAt: new Date("2026-12-03T10:00:00Z"), updatedAt: new Date("2026-12-03T10:00:00Z"), __v: 5 };
const session = { testSession: true };
const status = expected => error => error.statusCode === expected;
const duplicate = () => Object.assign(new Error("Private duplicate index details"), { code: 11000 });

function query(value) {
  const result = Promise.resolve(value);
  for (const method of ["select", "sort", "skip", "limit", "session"]) result[method] = () => result;
  result.lean = () => result;
  return result;
}

function setup(t, actor = employee) {
  t.mock.method(Employee, "findById", () => query(actor));
  t.mock.method(AssetRequest, "findOne", () => query(row));
  t.mock.method(Employee, "findOneAndUpdate", (filter, update, options) => {
    assert.deepEqual(filter, { _id: employeeId });
    assert.deepEqual(update, { $inc: { __v: 1 } });
    assert.equal(options.session, session);
    return query(employee);
  });
  t.mock.method(AssetCategory, "findById", () => query(category));
  t.mock.method(AssetRequest, "init", async () => {});
  const transaction = t.mock.method(mongoose.connection, "transaction", async callback => callback(session));
  const create = t.mock.method(AssetRequest, "create", async (records, options) => {
    assert.equal(options.session, session);
    return records.map(record => ({ ...row, ...record }));
  });
  return { transaction, create };
}

test("request input accepts one category/reason and rejects forged identity, state, item and upload fields", () => {
  assert.deepEqual(parseAssetRequestInput(input), { categoryId, description: input.description.trim() });
  assert.equal(parseAssetRequestInput({ ...input, description: "x".repeat(1000) }).description.length, 1000);
  for (const changes of [{ description: " " }, { description: "x".repeat(1001) }, { description: null },
    { categoryId: "bad" }, { categoryId: { $ne: null } }, { employeeId: adminId }, { type: "repair" },
    { status: "approved" }, { assetId: categoryId }, { quantity: 2 }, { photos: [] }, { createdAt: "2026-01-01" }]) {
    assert.throws(() => parseAssetRequestInput({ ...input, ...changes }), status(400));
  }
});

test("request queries enforce privacy, known type/status, safe pagination and strict fields", () => {
  assert.deepEqual(parseAssetRequestQuery(), { page: 1, limit: 20 });
  assert.equal(parseAssetRequestQuery({ employeeId, status: "approved", type: "new" }, true).employeeId, employeeId);
  assert.equal(parseAssetRequestQuery({ status: "completed" }).status, "completed");
  assert.equal(parseAssetRequestQuery({ type: "repair" }).type, "repair");
  for (const filters of [{ employeeId }, { type: "unknown" }, { status: "unknown" },
    { page: "0" }, { limit: "101" }, { page: "9007199254740991" }, { categoryId: "bad" },
    { status: ["pending"] }, { categoryId: { $ne: null } }, { search: "Monitor" }]) {
    assert.throws(() => parseAssetRequestQuery(filters), status(400));
  }
});

test("decisions require a rejection reason, trim remarks and cancellation accepts no fields", () => {
  assert.deepEqual(parseAssetRequestDecision({ decision: "approved" }), { decision: "approved" });
  assert.equal(parseAssetRequestDecision({ decision: "rejected", remark: " Not required " }).remark, "Not required");
  assert.equal(parseAssetRequestDecision({ decision: "approved", remark: "a".repeat(1000) }).remark.length, 1000);
  for (const data of [{ decision: "rejected" }, { decision: "rejected", remark: " " },
    { decision: "approved", remark: null }, { decision: "approved", remark: "a".repeat(1001) },
    { decision: "completed" }, { decision: "approved", decidedBy: employeeId }]) {
    assert.throws(() => parseAssetRequestDecision(data), status(400));
  }
  assert.deepEqual(parseAssetRequestCancellation(), {});
  assert.deepEqual(parseAssetRequestCancellation({}), {});
  for (const data of [null, [], { reason: "Cancel" }, { employeeId }]) {
    assert.throws(() => parseAssetRequestCancellation(data), status(400));
  }
});

test("request model retains identities and defaults to Pending without a physical item", async () => {
  const request = new AssetRequest({ employeeId, type: "new", ...input });
  await request.validate();
  assert.equal(request.status, "pending");
  assert.equal(request.decidedAt, null);
  assert.equal(request.remark, null);
  assert.equal(request.cancelledAt, null);
  assert.equal(request.description, input.description.trim());
  for (const changes of [{ employeeId: null }, { type: "repair" }, { categoryId: null },
    { description: " " }, { description: "a".repeat(1001) }, { status: "unknown" }]) {
    await assert.rejects(new AssetRequest({ employeeId, type: "new", ...input, ...changes }).validate());
  }
  const unique = AssetRequest.schema.indexes().find(([, options]) => options.unique);
  assert.deepEqual(unique[0], { employeeId: 1, categoryId: 1 });
  assert.deepEqual(unique[1].partialFilterExpression, { type: "new", status: { $in: ["pending", "approved"] } });
});

test("submission uses the guarded employee and server type/state; response excludes metadata", async t => {
  const { create } = setup(t);
  const result = await createAssetRequest({ actorId: employeeId, input });
  assert.deepEqual(create.mock.calls[0].arguments[0], [{ ...input, description: input.description.trim(), employeeId, type: "new", status: "pending" }]);
  assert.equal(result.employeeId, employeeId);
  assert.equal(result.status, "pending");
  assert.deepEqual(result.category, category);
  assert.equal(result.decidedBy, null);
  assert.ok(!Object.hasOwn(result, "__v"));
  assert.equal(result.assetId, null);
  assert.equal(result.assignmentId, null);
  assert.equal(result.completedBy, null);
  assert.equal(result.completedAt, null);
});

test("submission checks active category and rechecks the stored employee in the transaction", async t => {
  const { create } = setup(t);
  for (const value of [null, { ...category, isActive: false }]) {
    t.mock.method(AssetCategory, "findById", () => query(value));
    await assert.rejects(createAssetRequest({ actorId: employeeId, input }), status(400));
  }
  t.mock.method(AssetCategory, "findById", () => query(category));
  for (const [value, expected] of [[null, 404], [{ ...employee, status: "disabled" }, 403], [{ ...employee, role: "admin" }, 403]]) {
    t.mock.method(Employee, "findOneAndUpdate", () => query(value));
    await assert.rejects(createAssetRequest({ actorId: employeeId, input }), status(expected));
  }
  assert.equal(create.mock.callCount(), 0);
});

test("duplicate requests map to conflict; unusable index stops writes and other failures propagate", async t => {
  const { transaction } = setup(t);
  t.mock.method(AssetRequest, "init", async () => { throw duplicate(); });
  await assert.rejects(createAssetRequest({ actorId: employeeId, input }), status(503));
  assert.equal(transaction.mock.callCount(), 0);
  t.mock.method(AssetRequest, "init", async () => {});
  t.mock.method(AssetRequest, "create", async () => { throw duplicate(); });
  await assert.rejects(createAssetRequest({ actorId: employeeId, input }), status(409));
  const failure = new Error("Private database failure");
  t.mock.method(AssetRequest, "create", async () => { throw failure; });
  await assert.rejects(createAssetRequest({ actorId: employeeId, input }), error => error === failure);
});

test("request lists scope employees, filter Admin results and project minimal safe labels", async t => {
  setup(t);
  const find = t.mock.method(AssetRequest, "find", filter => {
    assert.deepEqual(filter, { type: { $in: ["new", "repair", "return"] }, employeeId }); return query([row]);
  });
  t.mock.method(AssetRequest, "countDocuments", async () => 1);
  t.mock.method(AssetCategory, "find", () => query([{ ...category, isActive: false, privateField: "secret" }]));
  const employeeFind = t.mock.method(Employee, "find", () => query([{ ...employee, passwordHash: "secret" }]));
  const own = await listOwnAssetRequests({ actorId: employeeId });
  assert.equal(own.items[0].category.isActive, false);
  assert.equal(own.items[0].employee, undefined);
  assert.equal(employeeFind.mock.callCount(), 0);
  assert.ok(!JSON.stringify(own).includes("secret"));
  t.mock.method(Employee, "findById", () => query(admin));
  find.mock.mockImplementation(filter => {
    assert.deepEqual(filter, { type: { $in: ["new", "repair", "return"] }, status: "pending", categoryId, employeeId });
    const result = query([row]);
    result.sort = sort => { assert.deepEqual(sort, { createdAt: -1, _id: -1 }); return result; };
    result.skip = offset => { assert.equal(offset, 5); return result; };
    result.limit = limit => { assert.equal(limit, 5); return result; };
    return result;
  });
  const all = await listAssetRequests({ actorId: adminId, query: { status: "pending", categoryId, employeeId, page: "2", limit: "5" } });
  assert.deepEqual(all.items[0].employee, { _id: employeeId, fullName: employee.fullName });
  assert.deepEqual(all.pagination, { page: 2, limit: 5, total: 1, totalPages: 1 });
  assert.ok(!JSON.stringify(all).includes("secret"));
});

test("empty request lists skip reference queries; missing labels preserve original IDs", async t => {
  setup(t, admin);
  const find = t.mock.method(AssetRequest, "find", () => query([]));
  t.mock.method(AssetRequest, "countDocuments", async () => 0);
  const categories = t.mock.method(AssetCategory, "find", () => query([]));
  const employees = t.mock.method(Employee, "find", () => query([]));
  const empty = await listAssetRequests({ actorId: adminId });
  assert.deepEqual(empty.items, []);
  assert.equal(empty.pagination.totalPages, 0);
  assert.equal(categories.mock.callCount(), 0);
  assert.equal(employees.mock.callCount(), 0);
  find.mock.mockImplementation(() => query([row]));
  const missing = (await listAssetRequests({ actorId: adminId })).items[0];
  assert.equal(missing.category, null);
  assert.equal(missing.categoryId, categoryId);
  assert.deepEqual(missing.employee, { _id: employeeId, fullName: null });
});

test("cancellation condition includes owner and Pending state and preserves request history", async t => {
  setup(t);
  t.mock.method(AssetCategory, "findById", () => query({ ...category, isActive: false }));
  t.mock.method(AssetRequest, "findOneAndUpdate", (filter, update, options) => {
    assert.deepEqual(filter, { _id: requestId, employeeId, type: { $in: ["new", "repair", "return"] }, status: "pending" });
    assert.equal(update.$set.status, "cancelled");
    assert.ok(update.$set.cancelledAt instanceof Date);
    assert.equal(options.runValidators, true);
    return query({ ...row, ...update.$set });
  });
  const result = await cancelAssetRequest({ actorId: employeeId, requestId });
  assert.equal(result._id, requestId);
  assert.equal(result.description, row.description);
  assert.equal(result.status, "cancelled");
  assert.equal(result.category.isActive, false);
});

test("cancellation hides other owners and rejects missing, repeated or decided requests", async t => {
  setup(t);
  t.mock.method(AssetRequest, "findOneAndUpdate", () => query(null));
  t.mock.method(AssetRequest, "exists", filter => {
    assert.deepEqual(filter, { _id: requestId, employeeId, type: { $in: ["new", "repair", "return"] } }); return query(null);
  });
  await assert.rejects(cancelAssetRequest({ actorId: employeeId, requestId }), status(404));
  t.mock.method(AssetRequest, "exists", () => query({ _id: requestId }));
  await assert.rejects(cancelAssetRequest({ actorId: employeeId, requestId }), status(409));
  await assert.rejects(cancelAssetRequest({ actorId: employeeId, requestId: "bad" }), status(400));
});

test("Admin decisions store server actor/time atomically and never issue or reserve inventory", async t => {
  setup(t, admin);
  for (const [model, method] of [[Asset, "create"], [Asset, "findOneAndUpdate"],
    [AssetAssignment, "create"], [AssetTagCounter, "findOneAndUpdate"]]) {
    t.mock.method(model, method, () => { throw new Error("Decisions must not touch inventory"); });
  }
  t.mock.method(AssetCategory, "findById", () => query({ ...category, isActive: false }));
  t.mock.method(AssetRequest, "findOneAndUpdate", (filter, update, options) => {
    assert.deepEqual(filter, { _id: requestId, type: { $in: ["new", "repair", "return"] }, status: "pending" });
    assert.equal(update.$set.decidedBy, adminId);
    assert.ok(update.$set.decidedAt instanceof Date);
    assert.equal(options.returnDocument, "after");
    return query({ ...row, ...update.$set });
  });
  const approved = await decideAssetRequest({ actorId: adminId, requestId, input: { decision: "approved" } });
  assert.equal(approved.status, "approved");
  assert.equal(approved.remark, null);
  assert.equal(approved.category.isActive, false);
  const rejected = await decideAssetRequest({ actorId: adminId, requestId, input: { decision: "rejected", remark: " Not needed " } });
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.remark, "Not needed");
});

test("decisions reject missing or non-Pending requests and never overwrite saved decisions", async t => {
  setup(t, admin);
  t.mock.method(AssetRequest, "findOneAndUpdate", () => query(null));
  t.mock.method(AssetRequest, "exists", () => query(null));
  await assert.rejects(decideAssetRequest({ actorId: adminId, requestId, input: { decision: "approved" } }), status(404));
  t.mock.method(AssetRequest, "exists", () => query({ _id: requestId }));
  await assert.rejects(decideAssetRequest({ actorId: adminId, requestId, input: { decision: "approved" } }), status(409));
  await assert.rejects(decideAssetRequest({ actorId: adminId, requestId: "bad", input: { decision: "approved" } }), status(400));
});

test("all request services enforce stored account roles/state and propagate read/write failures", async t => {
  setup(t);
  for (const account of [null, { ...employee, status: "disabled" }, { ...employee, role: "manager" }]) {
    t.mock.method(Employee, "findById", () => query(account));
    const expected = account ? 403 : 404;
    for (const operation of [() => createAssetRequest({ actorId: employeeId, input }),
      () => listOwnAssetRequests({ actorId: employeeId }), () => listAssetRequests({ actorId: employeeId }),
      () => cancelAssetRequest({ actorId: employeeId, requestId }),
      () => decideAssetRequest({ actorId: employeeId, requestId, input: { decision: "approved" } })]) {
      await assert.rejects(operation(), status(expected));
    }
  }
  t.mock.method(Employee, "findById", () => query(admin));
  await assert.rejects(listOwnAssetRequests({ actorId: adminId }), status(403));
  await assert.rejects(createAssetRequest({ actorId: adminId, input }), status(403));
  t.mock.method(Employee, "findById", () => query(employee));
  await assert.rejects(listAssetRequests({ actorId: employeeId }), status(403));
  const failure = new Error("Private read/write failure");
  t.mock.method(AssetRequest, "find", () => { throw failure; });
  t.mock.method(AssetRequest, "findOneAndUpdate", () => { throw failure; });
  await assert.rejects(listOwnAssetRequests({ actorId: employeeId }), error => error === failure);
  await assert.rejects(cancelAssetRequest({ actorId: employeeId, requestId }), error => error === failure);
});

test("five request routes use real JWT middleware, correct roles, safe lists and protected mutations", async t => {
  setup(t);
  const current = { ...employee };
  t.mock.method(Employee, "findById", () => query(current));
  t.mock.method(AssetRequest, "find", () => query([row]));
  t.mock.method(AssetRequest, "countDocuments", async () => 1);
  t.mock.method(AssetCategory, "find", () => query([category]));
  t.mock.method(Employee, "find", () => query([employee]));
  t.mock.method(AssetRequest, "findOneAndUpdate", (filter, update) => query({ ...row, ...update.$set }));
  const authSession = { _id: requestId, employeeId, passwordVersion: 0, expiresAt: new Date(Date.now() + 60_000) };
  const cookie = `hrms_session=${issueSessionTokens(authSession, 0).accessToken}`;
  t.mock.method(AuthSession, "findOne", () => query(authSession));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, "listening");
  async function check(method, path, body, expected, headers = { Cookie: cookie, Origin: "http://localhost:5173" }) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/assets${path}`, {
      method, headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(response.status, expected);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return response.json();
  }
  const ownActions = [["POST", "/requests", input], ["GET", "/requests/me"], ["PATCH", `/requests/${requestId}/cancel`]];
  const adminActions = [["GET", "/requests"], ["PATCH", `/requests/${requestId}/decision`, { decision: "approved" }]];
  for (const [method, path, body] of [...ownActions, ...adminActions]) await check(method, path, body, 401, {});
  for (const [method, path, body] of ownActions) await check(method, path, body, method === "POST" ? 201 : 200);
  for (const [method, path, body] of adminActions) await check(method, path, body, 403);
  await check("GET", `/requests/me?employeeId=${adminId}`, null, 400);
  await check("POST", "/requests", input, 403, { Cookie: cookie, Origin: "https://wrong.example" });
  current.role = "admin";
  for (const [method, path, body] of ownActions) await check(method, path, body, 403);
  for (const [method, path, body] of adminActions) await check(method, path, body, 200);
  current.status = "disabled";
  await check("GET", "/requests", null, 403);
});

test("failed response-label reads cannot save an Admin decision or employee cancellation", async t => {
  setup(t, admin);
  const write = t.mock.method(AssetRequest, "findOneAndUpdate", () => { throw new Error("Must not mutate after failed category read"); });
  const failure = new Error("Controlled category lookup failure");
  t.mock.method(AssetCategory, "findById", () => { throw failure; });
  await assert.rejects(decideAssetRequest({ actorId: adminId, requestId, input: { decision: "approved" } }), error => error === failure);
  t.mock.method(Employee, "findById", () => query(employee));
  await assert.rejects(cancelAssetRequest({ actorId: employeeId, requestId }), error => error === failure);
  assert.equal(write.mock.callCount(), 0);
});

test("pre-write Pending lookup preserves private missing-record and state-conflict responses", async t => {
  setup(t);
  t.mock.method(AssetRequest, "findOne", filter => {
    assert.equal(filter.employeeId, employeeId);
    assert.equal(filter.status, "pending"); return query(null);
  });
  const write = t.mock.method(AssetRequest, "findOneAndUpdate", () => { throw new Error("No Pending request to change"); });
  const exists = t.mock.method(AssetRequest, "exists", () => query(null));
  await assert.rejects(cancelAssetRequest({ actorId: employeeId, requestId }), status(404));
  exists.mock.mockImplementation(() => query({ _id: requestId }));
  await assert.rejects(cancelAssetRequest({ actorId: employeeId, requestId }), status(409));
  assert.equal(write.mock.callCount(), 0);
});

test("Pending pre-read does not remove the final conditional update against competing decisions", async t => {
  setup(t, admin);
  const labels = t.mock.method(AssetCategory, "findById", () => query(category));
  t.mock.method(AssetRequest, "findOneAndUpdate", filter => {
    assert.equal(filter.status, "pending"); return query(null);
  });
  t.mock.method(AssetRequest, "exists", () => query({ _id: requestId }));
  await assert.rejects(decideAssetRequest({ actorId: adminId, requestId, input: { decision: "approved" } }), status(409));
  assert.equal(labels.mock.callCount(), 1);
});

test("successful decisions perform no further category reads after saving", async t => {
  setup(t, admin);
  let saved = false;
  const labels = t.mock.method(AssetCategory, "findById", () => {
    assert.equal(saved, false); return query(category);
  });
  t.mock.method(AssetRequest, "findOneAndUpdate", (filter, update) => {
    saved = true; return query({ ...row, ...update.$set });
  });
  const result = await decideAssetRequest({ actorId: adminId, requestId, input: { decision: "approved" } });
  assert.equal(result.status, "approved");
  assert.equal(labels.mock.callCount(), 1);
});
