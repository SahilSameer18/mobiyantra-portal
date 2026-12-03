import "./helpers/auth.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { Asset } from "../src/modules/assets/asset.model.js";
import { AssetTagCounter } from "../src/modules/assets/asset-tag-counter.model.js";
import { AssetCategory } from "../src/modules/assets/asset-category.model.js";
import { Employee } from "../src/modules/employees/employee.model.js";
import { AuthSession } from "../src/modules/auth/auth.model.js";
import { issueSessionTokens } from "../src/modules/auth/auth.session.js";
import { parseAssetInput, parseAssetUpdate, parseAssetQuery } from "../src/modules/assets/asset.validation.js";
import { createAsset, listAssets, updateAsset } from "../src/modules/assets/asset.service.js";
import app from "../src/app.js";

const actorId = "100000000000000000000001";
const categoryId = "800000000000000000000001";
const assetId = "900000000000000000000001";
const category = { _id: categoryId, name: "Laptop", isActive: true };
const input = { name: " Dell   Latitude 5440 ", categoryId };
const row = { _id: assetId, assetTag: "AST-000001", name: "Dell Latitude 5440", categoryId,
  serialNumber: null, createdAt: new Date("2026-12-03T05:00:00Z"), updatedAt: new Date("2026-12-03T05:00:00Z"), __v: 5 };
const conflict = () => Object.assign(new Error("Private duplicate index error"), { code: 11000 });

function query(value) {
  const result = Promise.resolve(value);
  for (const method of ["select", "collation", "sort", "skip", "limit"]) result[method] = () => result;
  result.lean = () => result;
  return result;
}

function account(t, record = { role: "admin", status: "active" }) {
  t.mock.method(Employee, "findById", () => query(record));
}

function setupCreate(t) {
  account(t);
  t.mock.method(AssetCategory, "findById", () => query(category));
  t.mock.method(Asset, "init", async () => {});
  let value = 0;
  const counter = t.mock.method(AssetTagCounter, "findOneAndUpdate", (filter, update, options) => {
    assert.equal(filter._id, "assetTag");
    assert.deepEqual(filter.value, { $gte: 0, $lt: Number.MAX_SAFE_INTEGER });
    assert.deepEqual(update, { $inc: { value: 1 } });
    assert.equal(options.upsert, true);
    assert.equal(options.returnDocument, "after");
    return query({ value: ++value });
  });
  const create = t.mock.method(Asset, "create", async data => ({ ...row, ...data }));
  return { counter, create };
}

test("Asset model normalizes names, defaults serial to null and validates identity fields", async () => {
  const asset = new Asset({ ...input, assetTag: "AST-000001" });
  await asset.validate();
  assert.equal(asset.name, "Dell Latitude 5440");
  assert.equal(asset.serialNumber, null);
  for (const changes of [{ name: " " }, { name: "x".repeat(201) }, { categoryId: "bad" },
    { categoryId: null }, { assetTag: "bad" }, { assetTag: null }, { serialNumber: " " },
    { serialNumber: "s".repeat(201) }]) {
    await assert.rejects(new Asset({ ...input, assetTag: "AST-000001", ...changes }).validate());
  }
  assert.equal(Asset.schema.path("assetTag").options.immutable, true);
  assert.ok(Asset.schema.indexes().some(([fields, options]) => fields.assetTag === 1 && options.unique));
  for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(new AssetTagCounter({ _id: "assetTag", value }).validate());
  }
});

test("inventory validation restricts fields, trims text, checks limits and permits explicit serial clearing", () => {
  assert.deepEqual(parseAssetInput(input), { name: "Dell Latitude 5440", categoryId });
  assert.equal(parseAssetInput({ ...input, name: ` ${"a".repeat(200)} ` }).name.length, 200);
  assert.equal(parseAssetInput({ ...input, serialNumber: "  SN-1  " }).serialNumber, "SN-1");
  assert.deepEqual(parseAssetUpdate({ serialNumber: null }), { serialNumber: null });
  for (const changes of [{ name: " " }, { name: "a".repeat(201) }, { categoryId: "bad" },
    { serialNumber: " " }, { serialNumber: 12 }, { serialNumber: "s".repeat(201) },
    { assetTag: "AST-123456" }, { employeeId: actorId }, { status: "assigned" },
    { brand: "Dell" }, { createdAt: "2026-01-01" }]) {
    assert.throws(() => parseAssetInput({ ...input, ...changes }), error => error.statusCode === 400);
  }
  for (const changes of [{}, { name: undefined }, { name: null }, { categoryId: null },
    { _id: assetId }, { assetTag: "AST-123456" }, { assignedTo: actorId }]) {
    assert.throws(() => parseAssetUpdate(changes), error => error.statusCode === 400);
  }
});

test("inventory query accepts only safe search/category/pagination inputs", () => {
  assert.deepEqual(parseAssetQuery(), { page: 1, limit: 20 });
  assert.deepEqual(parseAssetQuery({ search: " Dell ", categoryId, page: "2", limit: "5" }),
    { search: "Dell", categoryId, page: 2, limit: 5 });
  for (const filters of [{ search: { $ne: null } }, { search: ["Dell"] }, { search: "a".repeat(201) },
    { categoryId: "bad" }, { page: "0" }, { page: "1.5" }, { limit: "101" },
    { page: "9007199254740991" }, { includeInactive: "true" }, { employeeId: actorId }, { status: "assigned" }]) {
    assert.throws(() => parseAssetQuery(filters), error => error.statusCode === 400);
  }
});

test("create allocates immutable sequential tags and permits identical model names", async (t) => {
  const { counter } = setupCreate(t);
  const first = await createAsset({ actorId, input });
  const second = await createAsset({ actorId, input });
  assert.equal(first.assetTag, "AST-000001");
  assert.equal(second.assetTag, "AST-000002");
  assert.equal(first.category.name, "Laptop");
  assert.equal(Object.hasOwn(first, "__v"), false);
  assert.equal(first.serialNumber, null);
  assert.equal(counter.mock.callCount(), 2);
});

test("invalid or inactive categories fail before tag allocation", async (t) => {
  const { counter, create } = setupCreate(t);
  for (const category of [null, { isActive: false }]) {
    t.mock.method(AssetCategory, "findById", () => query(category));
    await assert.rejects(createAsset({ actorId, input }), error => error.statusCode === 400);
  }
  await assert.rejects(createAsset({ actorId, input: { ...input, assetTag: "forged" } }), error => error.statusCode === 400);
  assert.equal(counter.mock.callCount(), 0);
  assert.equal(create.mock.callCount(), 0);
});

test("first-counter duplicate retries once and tag formatting grows beyond six digits", async (t) => {
  setupCreate(t);
  let calls = 0;
  t.mock.method(AssetTagCounter, "findOneAndUpdate", () => {
    if (++calls === 1) throw conflict();
    return query({ value: 1000000 });
  });
  assert.equal((await createAsset({ actorId, input })).assetTag, "AST-1000000");
  assert.equal(calls, 2);
});

test("corrupt/exhausted counter fails safely and duplicate retry is bounded", async (t) => {
  const { create } = setupCreate(t);
  const counter = t.mock.method(AssetTagCounter, "findOneAndUpdate", () => { throw conflict(); });
  await assert.rejects(createAsset({ actorId, input }), error => error.statusCode === 409);
  assert.equal(counter.mock.callCount(), 2);
  for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    counter.mock.mockImplementation(() => query({ value }));
    await assert.rejects(createAsset({ actorId, input }), error => error.statusCode === 409);
  }
  assert.equal(create.mock.callCount(), 0);
});

test("failed insertion consumes its number without rewinding or retrying inventory writes", async (t) => {
  const { create } = setupCreate(t);
  const failure = new Error("Private storage outage");
  create.mock.mockImplementationOnce(async () => { throw failure; });
  await assert.rejects(createAsset({ actorId, input }), error => error === failure);
  assert.equal((await createAsset({ actorId, input })).assetTag, "AST-000002");
  assert.equal(create.mock.callCount(), 2);
  create.mock.mockImplementation(async () => { throw conflict(); });
  await assert.rejects(createAsset({ actorId, input }), error => error.statusCode === 409);
  assert.equal(create.mock.callCount(), 3);
});

test("inventory index initialization fails closed before issuing a tag", async (t) => {
  const { counter } = setupCreate(t);
  t.mock.method(Asset, "init", async () => { throw conflict(); });
  await assert.rejects(createAsset({ actorId, input }), error => error.statusCode === 503);
  assert.equal(counter.mock.callCount(), 0);
});

test("inventory list uses literal search, filters and stable pages with safe inactive category labels", async (t) => {
  account(t);
  t.mock.method(Asset, "find", filter => {
    assert.equal(filter.categoryId, categoryId);
    for (const part of filter.$or) {
      const expression = new RegExp(Object.values(part)[0].$regex, "i");
      assert.equal(expression.test("Literal .*[ text"), true);
      assert.equal(expression.test("unrelated"), false);
    }
    const result = query([row]);
    result.sort = sort => { assert.deepEqual(sort, { createdAt: -1, _id: -1 }); return result; };
    result.skip = offset => { assert.equal(offset, 5); return result; };
    result.limit = limit => { assert.equal(limit, 5); return result; };
    return result;
  });
  t.mock.method(Asset, "countDocuments", async () => 7);
  t.mock.method(AssetCategory, "find", filter => {
    assert.deepEqual(filter, { _id: { $in: [categoryId] } });
    return query([{ ...category, isActive: false, privateField: "hidden" }]);
  });
  const result = await listAssets({ actorId, query: { search: ".*[", categoryId, page: "2", limit: "5" } });
  assert.deepEqual(result.pagination, { page: 2, limit: 5, total: 7, totalPages: 2 });
  assert.deepEqual(result.items[0].category, { ...category, isActive: false });
  assert.equal(Object.hasOwn(result.items[0], "__v"), false);
});

test("empty inventory stays empty and broken category references retain the original ID", async (t) => {
  account(t);
  const find = t.mock.method(Asset, "find", () => query([]));
  t.mock.method(Asset, "countDocuments", async () => 0);
  const categories = t.mock.method(AssetCategory, "find", () => query([]));
  const empty = await listAssets({ actorId });
  assert.deepEqual(empty.items, []);
  assert.equal(empty.pagination.totalPages, 0);
  assert.equal(categories.mock.callCount(), 0);
  find.mock.mockImplementation(() => query([row]));
  const result = await listAssets({ actorId });
  assert.equal(result.items[0].categoryId, categoryId);
  assert.equal(result.items[0].category, null);
});

test("metadata edits preserve tag and inactive category; serial can be explicitly cleared", async (t) => {
  account(t);
  t.mock.method(AssetCategory, "findById", () => query({ ...category, isActive: false }));
  const update = t.mock.method(Asset, "findByIdAndUpdate", (id, changes, options) => {
    assert.equal(id, assetId);
    assert.deepEqual(changes, { $set: { serialNumber: null } });
    assert.equal(options.runValidators, true);
    return query(row);
  });
  const result = await updateAsset({ actorId, assetId, input: { serialNumber: null } });
  assert.equal(result.assetTag, row.assetTag);
  assert.equal(result.category.isActive, false);
  await assert.rejects(updateAsset({ actorId, assetId, input: { categoryId } }), error => error.statusCode === 400);
  await assert.rejects(updateAsset({ actorId, assetId: "bad", input: { name: "Changed" } }), error => error.statusCode === 400);
  assert.equal(update.mock.callCount(), 1);
  update.mock.mockImplementation(() => query(null));
  await assert.rejects(updateAsset({ actorId, assetId, input: { name: "Changed" } }), error => error.statusCode === 404);
});

test("all inventory services enforce stored active Admin permission", async (t) => {
  const find = t.mock.method(Asset, "find", () => { throw new Error("Must not read inventory"); });
  for (const [record, status] of [[null, 404], [{ role: "employee", status: "active" }, 403],
    [{ role: "admin", status: "disabled" }, 403], [{ role: "manager", status: "active" }, 403]]) {
    account(t, record);
    for (const operation of [() => createAsset({ actorId, input }), () => listAssets({ actorId }),
      () => updateAsset({ actorId, assetId, input: { name: "Changed" } })]) {
      await assert.rejects(operation(), error => error.statusCode === status);
    }
  }
  await assert.rejects(listAssets({ actorId: "bad" }), error => error.statusCode === 400);
  assert.equal(find.mock.callCount(), 0);
});

test("inventory read and patch database failures are not replaced with success", async (t) => {
  account(t);
  const failure = new Error("Private database outage");
  t.mock.method(Asset, "find", () => { throw failure; });
  await assert.rejects(listAssets({ actorId }), error => error === failure);
  t.mock.method(Asset, "findByIdAndUpdate", () => { throw failure; });
  await assert.rejects(updateAsset({ actorId, assetId, input: { name: "Changed" } }), error => error === failure);
});

test("main-app inventory routes use real JWT checks, Admin roles and protected writes", async (t) => {
  setupCreate(t);
  const actor = { _id: actorId, role: "admin", status: "active", fullName: "Alex Example", email: "alex@example.test", passwordVersion: 0 };
  account(t, actor);
  const session = { _id: "700000000000000000000001", employeeId: actorId, passwordVersion: 0, expiresAt: new Date(Date.now() + 60_000) };
  const cookie = `hrms_session=${issueSessionTokens(session, 0).accessToken}`;
  t.mock.method(AuthSession, "findOne", () => query(session));
  t.mock.method(Asset, "find", () => query([row]));
  t.mock.method(Asset, "countDocuments", async () => 1);
  t.mock.method(Asset, "findByIdAndUpdate", (id, changes) => query({ ...row, ...changes.$set }));
  t.mock.method(AssetCategory, "find", () => query([category]));
  t.mock.method(AssetCategory, "countDocuments", async () => 1);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/api/assets`;
  const send = (method, path, body, headers = { Cookie: cookie, Origin: "http://localhost:5173" }) => fetch(base + path, {
    method, headers: { ...headers, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const operations = [["POST", "/", input], ["GET", "/"], ["PATCH", `/${assetId}`, { serialNumber: null }]];
  for (const [method, path, body] of operations) {
    const response = await send(method, path, body);
    assert.equal(response.status, method === "POST" ? 201 : 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal((await response.json()).success, true);
    const anonymous = await send(method, path, body, {});
    assert.equal(anonymous.status, 401);
    await anonymous.arrayBuffer();
  }
  // Existing static category routes remain separate from inventory operations.
  const choices = await send("GET", "/categories");
  assert.equal(choices.status, 200);
  await choices.arrayBuffer();
  actor.role = "employee";
  for (const [method, path, body] of operations) {
    const response = await send(method, path, body);
    assert.equal(response.status, 403);
    await response.arrayBuffer();
  }
  actor.role = "admin";
  const forged = await send("POST", "/", { ...input, assetTag: "AST-123456" });
  assert.equal(forged.status, 400);
  await forged.arrayBuffer();
  const badOrigin = await send("POST", "/", input, { Cookie: cookie, Origin: "https://unrelated.example" });
  assert.equal(badOrigin.status, 403);
  await badOrigin.arrayBuffer();
  actor.status = "disabled";
  const disabled = await send("GET", "/");
  assert.equal(disabled.status, 403);
  await disabled.arrayBuffer();
});
