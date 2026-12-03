import "./helpers/auth.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { AssetCategory } from "../src/modules/assets/asset-category.model.js";
import { Employee } from "../src/modules/employees/employee.model.js";
import { AuthSession } from "../src/modules/auth/auth.model.js";
import { issueSessionTokens } from "../src/modules/auth/auth.session.js";
import { parseCategoryInput, parseCategoryUpdate, parseCategoryQuery } from "../src/modules/assets/asset.validation.js";
import { createAssetCategory, updateAssetCategory, listAssetCategories } from "../src/modules/assets/asset.service.js";
import app from "../src/app.js";

const actorId = "100000000000000000000001";
const categoryId = "800000000000000000000001";
const timestamp = new Date("2026-12-03T05:00:00.000Z");
const category = { _id: categoryId, name: "Laptop", isActive: true,
  createdAt: timestamp, updatedAt: timestamp, __v: 9 };

function query(value) {
  const result = Promise.resolve(value);
  for (const name of ["select", "collation", "sort", "skip", "limit"]) result[name] = () => result;
  result.lean = () => result;
  return result;
}

function account(t, record = { role: "admin", status: "active" }) {
  t.mock.method(Employee, "findById", () => query(record));
}

test("category model normalizes whitespace, defaults active, and rejects missing/long names", async () => {
  const item = new AssetCategory({ name: "  Laptop\t  Accessories\n " });
  await item.validate();
  assert.equal(item.name, "Laptop Accessories");
  assert.equal(item.isActive, true);
  for (const name of [null, "  ", "a".repeat(101)]) {
    await assert.rejects(new AssetCategory({ name }).validate());
  }
  const [[keys, options]] = AssetCategory.schema.indexes();
  assert.deepEqual(keys, { name: 1 });
  assert.equal(options.unique, true);
  assert.deepEqual(options.collation, { locale: "en", strength: 2 });
});

test("category input validates normalized length and rejects privilege fields and coercion", () => {
  assert.deepEqual(parseCategoryInput({ name: "  Laptop\n\tAccessories " }), { name: "Laptop Accessories" });
  assert.equal(parseCategoryInput({ name: ` ${"a".repeat(100)} ` }).name.length, 100);
  for (const input of [null, [], {}, { name: " " }, { name: 12 }, { name: "a".repeat(101) },
    { name: "Laptop", isActive: false }, { name: "Laptop", employeeId: actorId }]) {
    assert.throws(() => parseCategoryInput(input), error => error.statusCode === 400);
  }
  assert.deepEqual(parseCategoryUpdate({ isActive: false }), { isActive: false });
  assert.deepEqual(parseCategoryUpdate({ name: " Monitor " }), { name: "Monitor" });
  for (const input of [{}, { name: undefined }, { isActive: "false" }, { isActive: null }, { __v: 1 }]) {
    assert.throws(() => parseCategoryUpdate(input), error => error.statusCode === 400);
  }
});

test("category query accepts explicit visibility and safe pagination only", () => {
  assert.deepEqual(parseCategoryQuery(), { includeInactive: false, page: 1, limit: 20 });
  assert.deepEqual(parseCategoryQuery({ includeInactive: "true", page: "2", limit: "5" }),
    { includeInactive: true, page: 2, limit: 5 });
  assert.equal(parseCategoryQuery({ includeInactive: "false" }).includeInactive, false);
  for (const input of [null, [], { includeInactive: true }, { includeInactive: "yes" },
    { includeInactive: ["true", "false"] }, { isActive: { $ne: false } }, { page: "0" },
    { page: "1.5" }, { page: "1e2" }, { page: "9007199254740991" },
    { limit: "101" }, { limit: "" }, { employeeId: actorId }]) {
    assert.throws(() => parseCategoryQuery(input), error => error.statusCode === 400);
  }
});

test("category listing scopes active choices, maps safe fields and returns pagination", async (t) => {
  account(t, { role: "employee", status: "active" });
  t.mock.method(AssetCategory, "find", (filter) => {
    assert.deepEqual(filter, { isActive: true });
    const result = query([category]);
    result.skip = offset => { assert.equal(offset, 5); return result; };
    result.limit = limit => { assert.equal(limit, 5); return result; };
    result.sort = sort => { assert.deepEqual(sort, { name: 1, _id: 1 }); return result; };
    return result;
  });
  t.mock.method(AssetCategory, "countDocuments", async filter => {
    assert.deepEqual(filter, { isActive: true }); return 7;
  });
  const result = await listAssetCategories({ actorId, query: { page: "2", limit: "5" } });
  assert.deepEqual(result.pagination, { page: 2, limit: 5, total: 7, totalPages: 2 });
  assert.equal(result.items[0].name, "Laptop");
  assert.equal(Object.hasOwn(result.items[0], "__v"), false);
});

test("only stored active Admin can include inactive categories; valid empty lists stay empty", async (t) => {
  account(t);
  const find = t.mock.method(AssetCategory, "find", filter => {
    assert.deepEqual(filter, {}); return query([]);
  });
  t.mock.method(AssetCategory, "countDocuments", async () => 0);
  const result = await listAssetCategories({ actorId, query: { includeInactive: "true" } });
  assert.deepEqual(result.items, []);
  assert.equal(result.pagination.totalPages, 0);
  account(t, { role: "employee", status: "active" });
  await assert.rejects(listAssetCategories({ actorId, query: { includeInactive: "true" } }), error => error.statusCode === 403);
  assert.equal(find.mock.callCount(), 1);
});

test("invalid, missing, inactive and unsupported accounts cannot access category operations", async (t) => {
  const read = t.mock.method(AssetCategory, "find", () => { throw new Error("Must not query categories"); });
  await assert.rejects(listAssetCategories({ actorId: "bad" }), error => error.statusCode === 400);
  for (const [record, status] of [[null, 404], [{ role: "admin", status: "disabled" }, 403],
    [{ role: "employee", status: "pending" }, 403], [{ role: "manager", status: "active" }, 403]]) {
    account(t, record);
    for (const operation of [
      () => listAssetCategories({ actorId }),
      () => createAssetCategory({ actorId, input: { name: "Laptop" } }),
      () => updateAssetCategory({ actorId, categoryId, input: { isActive: false } }),
    ]) await assert.rejects(operation(), error => error.statusCode === status);
  }
  assert.equal(read.mock.callCount(), 0);
});

test("Admin creation validates first, waits for indexes and returns no internal metadata", async (t) => {
  account(t);
  let initialized = false;
  const init = t.mock.method(AssetCategory, "init", async () => { initialized = true; });
  const create = t.mock.method(AssetCategory, "create", async input => {
    assert.equal(initialized, true);
    assert.deepEqual(input, { name: "Laptop" });
    return category;
  });
  await assert.rejects(createAssetCategory({ actorId, input: { name: " " } }), error => error.statusCode === 400);
  assert.equal(init.mock.callCount(), 0);
  const result = await createAssetCategory({ actorId, input: { name: " Laptop " } });
  assert.equal(result.isActive, true);
  assert.equal(Object.hasOwn(result, "__v"), false);
  assert.equal(create.mock.callCount(), 1);
  account(t, { role: "employee", status: "active" });
  await assert.rejects(createAssetCategory({ actorId, input: { name: "Laptop" } }), error => error.statusCode === 403);
});

test("patch preserves omitted fields and the category identity while deactivating/reactivating", async (t) => {
  account(t);
  t.mock.method(AssetCategory, "init", async () => {});
  t.mock.method(AssetCategory, "findByIdAndUpdate", (id, update, options) => {
    assert.equal(id, categoryId);
    assert.deepEqual(update, { $set: { isActive: false } });
    assert.equal(options.runValidators, true);
    return query({ ...category, isActive: false });
  });
  const result = await updateAssetCategory({ actorId, categoryId, input: { isActive: false } });
  assert.equal(result._id, categoryId);
  assert.equal(result.name, "Laptop");
  assert.equal(result.isActive, false);
  await assert.rejects(updateAssetCategory({ actorId, categoryId: "bad", input: { isActive: false } }), error => error.statusCode === 400);
  t.mock.method(AssetCategory, "findByIdAndUpdate", () => query(null));
  await assert.rejects(updateAssetCategory({ actorId, categoryId, input: { isActive: true } }), error => error.statusCode === 404);
});

test("create and rename translate database uniqueness conflicts to 409", async (t) => {
  account(t);
  t.mock.method(AssetCategory, "init", async () => {});
  const duplicate = Object.assign(new Error("Private index error"), { code: 11000 });
  t.mock.method(AssetCategory, "create", async () => { throw duplicate; });
  t.mock.method(AssetCategory, "findByIdAndUpdate", () => ({ select() { return this; }, lean: async () => { throw duplicate; } }));
  await assert.rejects(createAssetCategory({ actorId, input: { name: "laptop" } }), error => error.statusCode === 409);
  await assert.rejects(updateAssetCategory({ actorId, categoryId, input: { name: "laptop" } }), error => error.statusCode === 409);
});

test("index failures prevent writes and duplicate cleanup allows recovery", async (t) => {
  account(t);
  const duplicate = Object.assign(new Error("Duplicate historical names"), { code: 11000 });
  t.mock.method(AssetCategory, "init", async () => { throw duplicate; });
  const indexes = t.mock.method(AssetCategory, "createIndexes", async () => { throw duplicate; });
  const create = t.mock.method(AssetCategory, "create", async () => category);
  await assert.rejects(createAssetCategory({ actorId, input: { name: "Laptop" } }), error => error.statusCode === 503);
  assert.equal(create.mock.callCount(), 0);
  indexes.mock.mockImplementation(async () => {});
  assert.equal((await createAssetCategory({ actorId, input: { name: "Laptop" } })).name, "Laptop");
});

test("database failures propagate instead of returning successful empty categories", async (t) => {
  const failure = new Error("Private database outage");
  account(t);
  t.mock.method(AssetCategory, "find", () => { throw failure; });
  await assert.rejects(listAssetCategories({ actorId }), error => error === failure);
  t.mock.method(AssetCategory, "init", async () => { throw failure; });
  await assert.rejects(createAssetCategory({ actorId, input: { name: "Laptop" } }), error => error === failure);
});

test("main-app category routes enforce real cookies, stored roles, origin and visibility", async (t) => {
  let actor = { _id: actorId, role: "admin", status: "active", fullName: "Alex Example", email: "alex@example.test", passwordVersion: 0 };
  account(t, actor);
  const session = { _id: "700000000000000000000001", employeeId: actorId, passwordVersion: 0, expiresAt: new Date(Date.now() + 60_000) };
  const cookie = `hrms_session=${issueSessionTokens(session, 0).accessToken}`;
  t.mock.method(AuthSession, "findOne", () => query(session));
  t.mock.method(AssetCategory, "init", async () => {});
  let saved = { ...category };
  t.mock.method(AssetCategory, "create", async input => { saved = { ...category, ...input }; return saved; });
  t.mock.method(AssetCategory, "find", filter => query(!filter.isActive || saved.isActive ? [saved] : []));
  t.mock.method(AssetCategory, "countDocuments", async filter => !filter.isActive || saved.isActive ? 1 : 0);
  t.mock.method(AssetCategory, "findByIdAndUpdate", (id, update) => {
    saved = { ...saved, ...update.$set }; return query(saved);
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/api/assets`;
  const send = (method, path, body, headers = { Cookie: cookie, Origin: "http://localhost:5173" }) => fetch(base + path, {
    method, headers: { ...headers, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  for (const [method, path] of [["GET", "/categories"], ["POST", "/categories"], ["PATCH", `/categories/${categoryId}`]]) {
    const response = await send(method, path, undefined, {});
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "no-store");
    await response.arrayBuffer();
  }
  const created = await send("POST", "/categories", { name: "  Laptop  " });
  assert.equal(created.status, 201);
  assert.equal(Object.hasOwn((await created.json()).data, "__v"), false);
  for (const isActive of [false, true, false]) {
    const response = await send("PATCH", `/categories/${categoryId}`, { isActive });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.isActive, isActive);
  }
  const all = await send("GET", "/categories?includeInactive=true");
  assert.equal((await all.json()).data.length, 1);
  actor.role = "employee";
  const active = await send("GET", "/categories");
  assert.equal(active.status, 200);
  assert.deepEqual((await active.json()).data, []);
  for (const [method, path, body] of [["GET", "/categories?includeInactive=true"],
    ["POST", "/categories", { name: "Monitor" }], ["PATCH", `/categories/${categoryId}`, { isActive: true }]]) {
    const response = await send(method, path, body);
    assert.equal(response.status, 403);
    await response.arrayBuffer();
  }
  actor.role = "admin";
  const originDenied = await send("POST", "/categories", { name: "Monitor" }, { Cookie: cookie, Origin: "https://unrelated.example" });
  assert.equal(originDenied.status, 403);
  await originDenied.arrayBuffer();
  actor.status = "disabled";
  const disabled = await send("GET", "/categories");
  assert.equal(disabled.status, 403);
  await disabled.arrayBuffer();
  actor.status = "active";
  for (const [method, path] of [["DELETE", `/categories/${categoryId}`], ["POST", `/${categoryId}/assignments`]]) {
    const unimplemented = await send(method, path);
    assert.equal(unimplemented.status, 404);
    await unimplemented.arrayBuffer();
  }
});
