import assert from "node:assert/strict";
import test, { before } from "node:test";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import https from "node:https";
import mongoose from "mongoose";
import { PDFDocument } from "pdf-lib";

process.env.NODE_ENV = "test";
process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/hrms_test";
process.env.CLIENT_ORIGIN = "http://localhost:5173";
process.env.JWT_ACCESS_SECRET = "test-access-secret-1234567890";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-1234567890";
process.env.CLOUDINARY_CLOUD_NAME = "fictional-cloud";
process.env.CLOUDINARY_API_KEY = "123456";
process.env.CLOUDINARY_API_SECRET = "fictional-secret";

const { default: app } = await import("../src/app.js");
const { Employee } = await import("../src/modules/employees/employee.model.js");
const { AuthSession } = await import("../src/modules/auth/auth.model.js");
const { Company } = await import(
  "../src/modules/organizations/organizations.model.js"
);
const { Payslip } = await import("../src/modules/payslips/payslip.model.js");
const { FileOperation } = await import(
  "../src/modules/storage/file-operation.model.js"
);
const { getStorageClient } = await import("../src/config/storage.js");
const { issueSessionTokens } = await import("../src/modules/auth/auth.session.js");

const adminId = "100000000000000000000001";
const empId = "100000000000000000000002";
const otherEmpId = "100000000000000000000003";
const disabledEmpId = "100000000000000000000004";
const companyId = "200000000000000000000001";

let pdf;
before(async () => {
  const document = await PDFDocument.create();
  document.addPage([100, 100]);
  pdf = Buffer.from(await document.save());
});

function query(fn) {
  let skip = 0;
  let limit = Infinity;
  let sortObj = null;
  const q = {
    select() {
      return q;
    },
    session() {
      return q;
    },
    sort(s) {
      sortObj = s;
      return q;
    },
    skip(n) {
      skip = n;
      return q;
    },
    limit(n) {
      limit = n;
      return q;
    },
    async lean() {
      let res = await fn();
      if (Array.isArray(res)) {
        if (sortObj) {
          res = res.slice().sort((a, b) => {
            if (b.year !== a.year) return b.year - a.year;
            if (b.month !== a.month) return b.month - a.month;
            return String(b._id).localeCompare(String(a._id));
          });
        }
        res = res.slice(skip, skip + limit);
      }
      return structuredClone(res);
    },
  };
  return q;
}

function setup(t) {
  const accounts = new Map([
    [adminId, { _id: adminId, role: "admin", status: "active", company: companyId }],
    [empId, { _id: empId, role: "employee", status: "active", company: companyId }],
    [otherEmpId, { _id: otherEmpId, role: "employee", status: "active", company: companyId }],
    [disabledEmpId, { _id: disabledEmpId, role: "employee", status: "disabled", company: companyId }],
  ]);
  const sessions = new Map(
    [...accounts.keys()].map((id, idx) => [
      id,
      {
        _id: `90000000000000000000000${idx}`,
        employeeId: id,
        passwordVersion: 0,
        expiresAt: new Date(Date.now() + 60000),
      },
    ]),
  );

  const state = {
    payslips: [],
    operations: new Map(),
    objects: new Map(),
    inside: false,
    failCreatePayslip: false,
    recipientGuards: [],
    afterUpload: null,
    failUpdatePayslip: false,
    failAttach: false,
  };
  const session = { inTransaction: () => state.inside };

  t.mock.method(mongoose.connection, "transaction", async (cb) => {
    const snapshot = {
      payslips: structuredClone(state.payslips),
      operations: new Map(
        [...state.operations.entries()].map(([k, v]) => [k, structuredClone(v)]),
      ),
    };
    state.inside = true;
    try {
      return await cb(session);
    } catch (error) {
      state.payslips = snapshot.payslips;
      state.operations = snapshot.operations;
      throw error;
    } finally {
      state.inside = false;
    }
  });

  t.mock.method(AuthSession, "findOne", (filter) =>
    query(() => sessions.get(String(filter.employeeId)) ?? null),
  );
  t.mock.method(Employee, "findById", (id) =>
    query(() => accounts.get(String(id)) ?? null),
  );
  t.mock.method(Employee, "findOneAndUpdate", async (filter, update, options) => {
    const acc = accounts.get(String(filter._id));
    if (
      acc &&
      (!filter.role || acc.role === filter.role) &&
      (!filter.status || (filter.status.$in
        ? filter.status.$in.includes(acc.status)
        : acc.status === filter.status)) &&
      (!filter.company || String(acc.company) === String(filter.company))
    ) {
      if (filter.role === "employee") {
        assert.equal(state.inside, true);
        assert.equal(options.session, session);
        assert.equal(update.$inc.__v, 1);
        state.recipientGuards.push(String(acc._id));
      }
      return acc;
    }
    return null;
  });
  t.mock.method(Company, "findById", (id) =>
    query(() =>
      String(id) === companyId ? { _id: companyId, name: "Acme Corp" } : null,
    ),
  );

  const matchPayslip = (doc, filter) => {
    if (filter._id && String(doc._id) !== String(filter._id)) return false;
    if (filter.employeeId && String(doc.employeeId) !== String(filter.employeeId))
      return false;
    if (filter.year !== undefined && doc.year !== filter.year) return false;
    if (filter.month !== undefined && doc.month !== filter.month) return false;
    if (filter.status && doc.status !== filter.status) return false;
    if (filter.__v !== undefined && doc.__v !== filter.__v) return false;
    if (
      filter.currentVersion !== undefined &&
      doc.currentVersion !== filter.currentVersion
    )
      return false;
    return true;
  };

  t.mock.method(Payslip, "findOne", (filter) =>
    query(() => state.payslips.find((d) => matchPayslip(d, filter)) ?? null),
  );
  t.mock.method(Payslip, "findById", (id) =>
    query(() => state.payslips.find((d) => String(d._id) === String(id)) ?? null),
  );
  t.mock.method(Payslip, "find", (filter) =>
    query(() => state.payslips.filter((d) => matchPayslip(d, filter))),
  );
  t.mock.method(Payslip, "countDocuments", async (filter) =>
    state.payslips.filter((d) => matchPayslip(d, filter)).length,
  );
  t.mock.method(Payslip, "create", async ([doc]) => {
    if (state.failCreatePayslip) throw new Error("Simulated save failure");
    const dup = state.payslips.find(
      (d) =>
        String(d.employeeId) === String(doc.employeeId) &&
        d.year === doc.year &&
        d.month === doc.month,
    );
    if (dup) {
      const err = new Error("duplicate");
      err.code = 11000;
      throw err;
    }
    const stored = {
      ...structuredClone(doc),
      _id: String(doc._id),
      createdAt: new Date(),
      updatedAt: new Date(),
      __v: 0,
    };
    state.payslips.push(stored);
    return [{ toObject: () => structuredClone(stored) }];
  });
  t.mock.method(Payslip, "updateOne", async (filter, update) => {
    if (state.failUpdatePayslip && filter.__v !== undefined)
      throw new Error("Simulated mutation failure");
    const found = state.payslips.find((d) => matchPayslip(d, filter));
    if (found) {
      Object.assign(found, structuredClone(update.$set ?? {}));
      for (const [field, value] of Object.entries(update.$push ?? {}))
        found[field].push(structuredClone(value));
      if (update.$inc?.__v) found.__v += update.$inc.__v;
    }
    return { matchedCount: found ? 1 : 0 };
  });

  t.mock.method(FileOperation, "create", async ([record]) => {
    state.operations.set(record._id, structuredClone(record));
  });
  t.mock.method(FileOperation, "findOne", (filter) =>
    query(() => {
      const op = filter._id ? state.operations.get(filter._id) : [...state.operations.values()].find((entry) =>
        Object.entries(filter).every(([key, value]) =>
          String(key === "file.storageKey" ? entry.file.storageKey : entry[key]) === String(value)));
      if (!op) return null;
      if (filter.environment && op.environment !== filter.environment)
        return null;
      return op;
    }),
  );
  t.mock.method(FileOperation, "updateOne", async (filter, update) => {
    if (state.failAttach && update.$set?.state === "attached")
      throw new Error("Simulated journal attachment failure");
    const op = state.operations.get(filter._id);
    if (!op) return { matchedCount: 0 };
    if (
      filter.state &&
      !(filter.state.$in
        ? filter.state.$in.includes(op.state)
        : filter.state === op.state)
    ) {
      return { matchedCount: 0 };
    }
    Object.assign(op, update.$set);
    return { matchedCount: 1 };
  });

  const client = getStorageClient();
  t.mock.method(console, "warn", () => {});
  t.mock.method(client.uploader, "upload_stream", (options, callback) => {
    const stream = new PassThrough();
    const chunks = [];
    stream.on("data", (c) => chunks.push(c));
    stream.on("finish", () => {
      const bytes = Buffer.concat(chunks);
      state.objects.set(options.public_id, bytes);
      state.afterUpload?.(accounts);
      callback(null, {
        public_id: options.public_id,
        resource_type: "raw",
        type: "authenticated",
        format: "pdf",
        bytes: bytes.length,
        asset_folder: options.asset_folder,
      });
    });
    return stream;
  });
  t.mock.method(https, "get", (url, _opts, cb) => {
    const key = url.searchParams.get("public_id");
    const bytes = state.objects.get(key);
    const res = new PassThrough();
    res.statusCode = bytes ? 200 : 404;
    res.headers = {
      "content-type": "application/pdf",
      ...(bytes ? { "content-length": String(bytes.length) } : {}),
    };
    queueMicrotask(() => {
      cb(res);
      res.end(bytes);
    });
    return { on() {}, destroy() {} };
  });

  state.cookie = (id) =>
    `hrms_session=${issueSessionTokens(sessions.get(id), 0).accessToken}`;
  return state;
}

async function serverFor(t) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function pdfForm({ employeeId = empId, year = "2026", month = "11", bytes = pdf, mime = "application/pdf", name = "payslip.pdf" } = {}) {
  const body = new FormData();
  if (employeeId !== undefined) body.append("employeeId", employeeId);
  if (year !== undefined) body.append("year", year);
  if (month !== undefined) body.append("month", month);
  if (bytes !== undefined)
    body.append("file", new Blob([bytes], { type: mime }), name);
  return body;
}

test("POST /api/payslips requires Admin cookie, trusted origin, valid PDF, and prevents duplicates", async (t) => {
  const s = setup(t);
  const base = await serverFor(t);

  const anon = await fetch(`${base}/api/payslips`, { method: "POST" });
  assert.equal(anon.status, 401);

  const empRes = await fetch(`${base}/api/payslips`, {
    method: "POST",
    headers: { Cookie: s.cookie(empId), Origin: "http://localhost:5173" },
    body: pdfForm(),
  });
  assert.equal(empRes.status, 403);

  const badOrigin = await fetch(`${base}/api/payslips`, {
    method: "POST",
    headers: { Cookie: s.cookie(adminId), Origin: "https://evil.example" },
    body: pdfForm(),
  });
  assert.equal(badOrigin.status, 403);

  // Publish for active employee
  const created = await fetch(`${base}/api/payslips`, {
    method: "POST",
    headers: { Cookie: s.cookie(adminId), Origin: "http://localhost:5173" },
    body: pdfForm(),
  });
  assert.equal(created.status, 201);
  const createdJson = await created.json();
  assert.equal(createdJson.data.status, "published");
  assert.equal(createdJson.data.currentVersion, 1);
  assert.equal(JSON.stringify(createdJson).includes("storageKey"), false);

  // Duplicate period returns 409
  const dup = await fetch(`${base}/api/payslips`, {
    method: "POST",
    headers: { Cookie: s.cookie(adminId), Origin: "http://localhost:5173" },
    body: pdfForm(),
  });
  assert.equal(dup.status, 409);

  // Disabled employee is also an eligible recipient
  const forDisabled = await fetch(`${base}/api/payslips`, {
    method: "POST",
    headers: { Cookie: s.cookie(adminId), Origin: "http://localhost:5173" },
    body: pdfForm({ employeeId: disabledEmpId }),
  });
  assert.equal(forDisabled.status, 201);
});

test("failed DB save after upload abandons the ready FileOperation without leaving a broken payslip", async (t) => {
  const s = setup(t);
  const base = await serverFor(t);
  s.failCreatePayslip = true;

  const res = await fetch(`${base}/api/payslips`, {
    method: "POST",
    headers: { Cookie: s.cookie(adminId), Origin: "http://localhost:5173" },
    body: pdfForm(),
  });
  assert.equal(res.status, 500);
  assert.equal(s.payslips.length, 0);
  const [op] = [...s.operations.values()];
  assert.equal(op.state, "cleanup");
});

test("publication guards the recipient in its save transaction, including disabled recipients", async (t) => {
  const s = setup(t);
  const base = await serverFor(t);
  for (const employeeId of [empId, disabledEmpId]) {
    const res = await fetch(`${base}/api/payslips`, {
      method: "POST",
      headers: { Cookie: s.cookie(adminId), Origin: "http://localhost:5173" },
      body: pdfForm({ employeeId }),
    });
    assert.equal(res.status, 201);
    assert.ok(s.recipientGuards.includes(employeeId));
  }
});

test("recipient eligibility is rechecked after upload and a rejected candidate is not published", async (t) => {
  const s = setup(t);
  const base = await serverFor(t);
  s.afterUpload = (accounts) => { accounts.get(empId).status = "pending"; };
  const res = await fetch(`${base}/api/payslips`, {
    method: "POST",
    headers: { Cookie: s.cookie(adminId), Origin: "http://localhost:5173" },
    body: pdfForm(),
  });
  assert.equal(res.status, 409);
  assert.equal(s.payslips.length, 0);
  assert.equal([...s.operations.values()][0].state, "cleanup");
});

test("empty and out-of-range Payslip lists keep array data and top-level pagination", async (t) => {
  const s = setup(t);
  const base = await serverFor(t);
  for (const [path, actorId] of [["/me", empId], ["", adminId]]) {
    const res = await fetch(`${base}/api/payslips${path}?page=3&limit=2`, {
      headers: { Cookie: s.cookie(actorId) },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.data, []);
    assert.deepEqual(body.pagination, { page: 3, limit: 2, total: 0, totalPages: 0 });
  }
});

test("GET /me, GET /, GET /:id, and GET /:id/file enforce owner/Admin visibility, headers, and disposition", async (t) => {
  const s = setup(t);
  const base = await serverFor(t);

  const pub1 = await fetch(`${base}/api/payslips`, {
    method: "POST",
    headers: { Cookie: s.cookie(adminId), Origin: "http://localhost:5173" },
    body: pdfForm({ month: "10" }),
  });
  const id1 = (await pub1.json()).data._id;

  // Manually mark one withdrawn record to verify employee isolation
  const pub2 = await fetch(`${base}/api/payslips`, {
    method: "POST",
    headers: { Cookie: s.cookie(adminId), Origin: "http://localhost:5173" },
    body: pdfForm({ month: "11" }),
  });
  const id2 = (await pub2.json()).data._id;
  s.payslips.find((d) => d._id === id2).status = "withdrawn";

  // Owner /me only sees published record
  const myList = await fetch(`${base}/api/payslips/me`, {
    headers: { Cookie: s.cookie(empId) },
  });
  assert.equal(myList.status, 200);
  const myJson = await myList.json();
  assert.equal(myJson.data.length, 1);
  assert.equal(myJson.data[0]._id, id1);
  assert.deepEqual(myJson.pagination, { page: 1, limit: 20, total: 1, totalPages: 1 });

  // Admin list sees both (including withdrawn)
  const adminList = await fetch(`${base}/api/payslips?employeeId=${empId}`, {
    headers: { Cookie: s.cookie(adminId) },
  });
  assert.equal(adminList.status, 200);
  const adminJson = await adminList.json();
  assert.equal(adminJson.data.length, 2);
  assert.deepEqual(adminJson.pagination, { page: 1, limit: 20, total: 2, totalPages: 1 });

  // Foreign employee gets 404 on detail & file
  const foreignDetail = await fetch(`${base}/api/payslips/${id1}`, {
    headers: { Cookie: s.cookie(otherEmpId) },
  });
  assert.equal(foreignDetail.status, 404);

  // Owner gets 404 on withdrawn detail & file; Admin still gets 200
  assert.equal(
    (await fetch(`${base}/api/payslips/${id2}`, { headers: { Cookie: s.cookie(empId) } })).status,
    404,
  );
  assert.equal(
    (await fetch(`${base}/api/payslips/${id2}`, { headers: { Cookie: s.cookie(adminId) } })).status,
    200,
  );

  // Owner cannot select ?version=
  assert.equal(
    (await fetch(`${base}/api/payslips/${id1}/file?version=1`, { headers: { Cookie: s.cookie(empId) } })).status,
    403,
  );

  // Inline view and attachment download return exact PDF bytes and security headers
  const inlineRes = await fetch(`${base}/api/payslips/${id1}/file`, {
    headers: { Cookie: s.cookie(empId) },
  });
  assert.equal(inlineRes.status, 200);
  assert.equal(inlineRes.headers.get("content-type"), "application/pdf");
  assert.equal(inlineRes.headers.get("cache-control"), "no-store");
  assert.equal(inlineRes.headers.get("x-content-type-options"), "nosniff");
  assert.match(inlineRes.headers.get("content-disposition"), /^inline; filename="payslip-2026-10\.pdf"$/);
  assert.deepEqual(Buffer.from(await inlineRes.arrayBuffer()), pdf);

  const dlRes = await fetch(`${base}/api/payslips/${id1}/file?download=true`, {
    headers: { Cookie: s.cookie(empId) },
  });
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get("content-disposition"), /^attachment; filename="payslip-2026-10\.pdf"$/);

  // Admin can read withdrawn file and gets 404 on non-existent version
  assert.equal(
    (await fetch(`${base}/api/payslips/${id2}/file?version=1`, { headers: { Cookie: s.cookie(adminId) } })).status,
    200,
  );
  assert.equal(
    (await fetch(`${base}/api/payslips/${id2}/file?version=9`, { headers: { Cookie: s.cookie(adminId) } })).status,
    404,
  );
});

function correctionForm(bytes = pdf, reason = "Corrected salary document") {
  const form = new FormData();
  form.append("correctionReason", reason);
  form.append("file", new Blob([bytes], { type: "application/pdf" }), "correction.pdf");
  return form;
}

async function payslipApi(base, state, method, path, body, actor = adminId) {
  const response = await fetch(`${base}/api/payslips${path}`, {
    method,
    headers: {
      Cookie: state.cookie(actor), Origin: "http://localhost:5173",
      ...(body !== undefined && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}

async function initialPayslip(base, state, employeeId = empId) {
  const response = await payslipApi(base, state, "POST", "", pdfForm({ employeeId }));
  assert.equal(response.status, 201);
  return response.body.data._id;
}

test("correction, withdrawal, hidden correction and republish retain private PDFs and audited history", async (t) => {
  const state = setup(t);
  const base = await serverFor(t);
  const id = await initialPayslip(base, state);
  const document = await PDFDocument.create();
  document.addPage([120, 120]);
  const correctedPdf = Buffer.from(await document.save());
  const correction = await payslipApi(base, state, "PUT", `/${id}/file`, correctionForm(correctedPdf));
  assert.equal(correction.status, 200);
  assert.equal(correction.body.data.currentVersion, 2);
  assert.equal(correction.body.data.status, "published");
  assert.equal(JSON.stringify(correction.body).includes("storageKey"), false);
  const file = async (actor, version, expected) => {
    const response = await fetch(`${base}/api/payslips/${id}/file${version ? `?version=${version}` : ""}`, {
      headers: { Cookie: state.cookie(actor) },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
  };
  await file(empId, null, correctedPdf);
  await file(adminId, 1, pdf);
  const withdrawn = await payslipApi(base, state, "PATCH", `/${id}/withdraw`, { reason: "  Wrong total  " });
  assert.equal(withdrawn.status, 200);
  assert.equal(withdrawn.body.data.withdrawalReason, "Wrong total");
  for (const path of [`/${id}`, `/${id}/file`])
    assert.equal((await payslipApi(base, state, "GET", path, undefined, empId)).status, 404);
  assert.deepEqual((await payslipApi(base, state, "GET", "/me", undefined, empId)).body.data, []);
  await file(adminId, 2, correctedPdf);
  const hiddenCorrection = await payslipApi(base, state, "PUT", `/${id}/file`, correctionForm(pdf, "Reconciled total"));
  assert.equal(hiddenCorrection.status, 200);
  assert.equal(hiddenCorrection.body.data.currentVersion, 3);
  assert.equal(hiddenCorrection.body.data.status, "withdrawn");
  assert.equal(hiddenCorrection.body.data.withdrawalReason, "Wrong total");
  assert.equal((await payslipApi(base, state, "GET", `/${id}/file`, undefined, empId)).status, 404);
  const republished = await payslipApi(base, state, "PATCH", `/${id}/publish`, {});
  assert.equal(republished.status, 200);
  assert.equal(republished.body.data.status, "published");
  assert.equal(republished.body.data.withdrawalReason, null);
  assert.equal(republished.body.data.withdrawnAt, null);
  await file(empId, null, pdf);
  await file(adminId, 2, correctedPdf);
  assert.equal((await payslipApi(base, state, "PATCH", `/${id}/publish`, {})).status, 409);
  const record = state.payslips[0];
  assert.equal(state.payslips.length, 1);
  assert.equal(record.versions.length, 3);
  assert.deepEqual(record.history.map((entry) => entry.action), ["published", "corrected", "withdrawn", "corrected", "republished"]);
  assert.equal(record.companySnapshot.name, "Acme Corp");
  assert.equal(new Set(record.versions.map((entry) => entry.file.storageKey)).size, 3);
  assert.ok([...state.operations.values()].every((entry) => entry.state === "attached"));
});

test("correction and visibility endpoints reject forged fields, invalid reasons, employee access and untrusted origins", async (t) => {
  const state = setup(t);
  const base = await serverFor(t);
  const id = await initialPayslip(base, state);
  for (const [method, path, body] of [
    ["PUT", `/${id}/file`, correctionForm()],
    ["PATCH", `/${id}/withdraw`, { reason: "Incorrect" }],
    ["PATCH", `/${id}/publish`, {}],
  ]) {
    assert.equal((await payslipApi(base, state, method, path, body, empId)).status, 403);
    assert.equal((await fetch(`${base}/api/payslips${path}`, { method })).status, 401);
    const denied = await fetch(`${base}/api/payslips${path}`, {
      method, headers: { Cookie: state.cookie(adminId), Origin: "https://evil.example" },
    });
    assert.equal(denied.status, 403);
  }
  for (const reason of [" ", "a".repeat(1001)]) {
    assert.equal((await payslipApi(base, state, "PUT", `/${id}/file`, correctionForm(pdf, reason))).status, 400);
    assert.equal((await payslipApi(base, state, "PATCH", `/${id}/withdraw`, { reason })).status, 400);
  }
  const forged = correctionForm(); forged.append("employeeId", otherEmpId);
  assert.equal((await payslipApi(base, state, "PUT", `/${id}/file`, forged)).status, 400);
  assert.equal((await payslipApi(base, state, "PATCH", `/${id}/withdraw`, { reason: "Test", actorId: otherEmpId })).status, 400);
  assert.equal((await payslipApi(base, state, "PATCH", `/${id}/publish`, { version: 1 })).status, 400);
  assert.equal(state.payslips[0].versions.length, 1);
  assert.equal(state.operations.size, 1);
});

test("correction rollback and stale guards preserve the previous PDF and never attach a failed candidate", async (t) => {
  const state = setup(t);
  const base = await serverFor(t);
  const id = await initialPayslip(base, state);
  const originalKey = state.payslips[0].versions[0].file.storageKey;
  for (const failure of ["failUpdatePayslip", "failAttach"]) {
    state[failure] = true;
    const response = await payslipApi(base, state, "PUT", `/${id}/file`, correctionForm());
    state[failure] = false;
    assert.equal(response.status, 500);
    assert.equal(state.payslips[0].currentVersion, 1);
    assert.equal(state.payslips[0].versions.length, 1);
    assert.equal(state.payslips[0].history.length, 1);
    assert.equal(state.payslips[0].versions[0].file.storageKey, originalKey);
  }
  state.afterUpload = () => { state.payslips[0].__v++; };
  assert.equal((await payslipApi(base, state, "PUT", `/${id}/file`, correctionForm())).status, 409);
  assert.equal(state.payslips[0].currentVersion, 1);
  assert.deepEqual([...state.operations.values()].map((op) => op.state), ["attached", "cleanup", "cleanup", "cleanup"]);
});

test("republish without correction preserves revision and refuses unavailable or unconfirmed PDFs", async (t) => {
  const state = setup(t);
  const base = await serverFor(t);
  const id = await initialPayslip(base, state, disabledEmpId);
  assert.equal((await payslipApi(base, state, "PATCH", `/${id}/withdraw`, { reason: "Review" })).status, 200);
  assert.equal((await payslipApi(base, state, "PATCH", `/${id}/withdraw`, { reason: "Again" })).status, 409);
  const operation = [...state.operations.values()][0];
  operation.state = "unknown";
  assert.equal((await payslipApi(base, state, "PATCH", `/${id}/publish`, {})).status, 409);
  operation.state = "attached";
  const objects = new Map(state.objects);
  state.objects.clear();
  assert.equal((await payslipApi(base, state, "PATCH", `/${id}/publish`, {})).status, 404);
  state.objects = objects;
  state.failUpdatePayslip = true;
  assert.equal((await payslipApi(base, state, "PATCH", `/${id}/publish`, {})).status, 500);
  state.failUpdatePayslip = false;
  assert.equal(state.payslips[0].status, "withdrawn");
  assert.equal(state.payslips[0].history.length, 2);
  const restored = await payslipApi(base, state, "PATCH", `/${id}/publish`);
  assert.equal(restored.status, 200);
  assert.equal(restored.body.data.currentVersion, 1);
  assert.equal(state.payslips[0].versions.length, 1);
  assert.equal(state.operations.size, 1);
});

test("correction rejects a recipient becoming ineligible during upload", async (t) => {
  const state = setup(t);
  const base = await serverFor(t);
  const id = await initialPayslip(base, state);
  state.afterUpload = (accounts) => { accounts.get(empId).status = "rejected"; };
  const result = await payslipApi(base, state, "PUT", `/${id}/file`, correctionForm());
  assert.equal(result.status, 409);
  assert.equal(state.payslips[0].versions.length, 1);
  assert.equal(state.payslips[0].status, "published");
});

test("a lost correction commit acknowledgement retains the committed revision and attached file", async (t) => {
  const state = setup(t);
  const base = await serverFor(t);
  const id = await initialPayslip(base, state);
  const transaction = mongoose.connection.transaction;
  let lostAcknowledgement = false;
  t.mock.method(mongoose.connection, "transaction", async function (callback) {
    const result = await transaction.call(this, callback);
    if (String(result?._id) === id && result?.currentVersion === 2 && !lostAcknowledgement) {
      lostAcknowledgement = true;
      throw new Error("Simulated lost commit acknowledgement");
    }
    return result;
  });
  const response = await payslipApi(base, state, "PUT", `/${id}/file`, correctionForm());
  assert.equal(response.status, 500);
  assert.equal(lostAcknowledgement, true);
  assert.equal(state.payslips[0].currentVersion, 2);
  assert.equal(state.payslips[0].history.length, 2);
  assert.deepEqual([...state.operations.values()].map((op) => op.state), ["attached", "attached"]);
  const detail = await payslipApi(base, state, "GET", `/${id}`, undefined, empId);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.data.currentVersion, 2);
});
