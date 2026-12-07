import assert from "node:assert/strict";
import test, { before } from "node:test";
import mongoose from "mongoose";
import { PassThrough } from "node:stream";
import https from "node:https";
import { PDFDocument } from "pdf-lib";

process.env.NODE_ENV = "test";
process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/hrms_test";
process.env.CLIENT_ORIGIN = "http://localhost:5173";
process.env.CLOUDINARY_CLOUD_NAME = "fictional-cloud";
process.env.CLOUDINARY_API_KEY = "123456";
process.env.CLOUDINARY_API_SECRET = "fictional-secret";

const { FileOperation } = await import(
  "../src/modules/storage/file-operation.model.js"
);
const { Payslip } = await import("../src/modules/payslips/payslip.model.js");
const { Employee } = await import("../src/modules/employees/employee.model.js");
const { getStorageClient } = await import("../src/config/storage.js");
const {
  startFileUpload,
  confirmFileAttached,
  scheduleFileCleanup,
  reconcileFileUpload,
  abandonFileUpload,
  processFileCleanup,
  inspectFileOperations,
} = await import("../src/modules/storage/file-operation.service.js");

let pdf;
before(async () => {
  const document = await PDFDocument.create();
  document.addPage([100, 100]);
  pdf = Buffer.from(await document.save());
});
const adminId = "aaaaaaaaaaaaaaaaaaaaaaaa";
const otherAdminId = "abababababababababababab";
const employeeId = "bbbbbbbbbbbbbbbbbbbbbbbb";
const payslipId = "cccccccccccccccccccccccc";
const companyId = "dddddddddddddddddddddddd";
const opId = "11111111-1111-4111-8111-111111111111";
const rejected = (status) => (error) => error.statusCode === status;

function makePayslipDoc({
  id = payslipId,
  status = "published",
  currentVersion = 1,
  versions = [
    {
      number: 1,
      file: {
        storageKey: `cld:v1:test:payslip:${opId}`,
        mimeType: "application/pdf",
        sizeBytes: pdf.length,
      },
      uploadedBy: adminId,
      uploadedAt: new Date("2026-11-30T10:00:00.000Z"),
      correctionReason: null,
    },
  ],
} = {}) {
  return {
    _id: id,
    employeeId,
    year: 2026,
    month: 11,
    companySnapshot: { companyId, name: "Acme Corp" },
    status,
    currentVersion,
    versions,
  };
}

function setupFixture(
  t,
  {
    actor = { _id: adminId, role: "admin", status: "active" },
    recipient = { _id: employeeId, role: "employee", status: "active" },
    payslip = null,
    operation = null,
  } = {},
) {
  const state = {
    actor: structuredClone(actor),
    recipient: structuredClone(recipient),
    payslip: structuredClone(payslip),
    operation: structuredClone(operation),
    inside: false,
    uploads: 0,
    deletes: 0,
    failCreate: false,
    uploadError: false,
    failReady: false,
    failDelete: false,
  };
  const session = { inTransaction: () => state.inside };
  const query = (value) => ({
    select() {
      return this;
    },
    session() {
      return this;
    },
    sort() {
      return this;
    },
    limit() {
      return this;
    },
    lean: async () => structuredClone(value),
  });
  const matches = (filter) => {
    const op = state.operation;
    return (
      op &&
      filter._id === op._id &&
      (!filter.environment || filter.environment === op.environment) &&
      (!filter.state ||
        (filter.state.$in
          ? filter.state.$in.includes(op.state)
          : filter.state === op.state)) &&
      (!filter.leaseId || filter.leaseId === op.leaseId) &&
      (!filter.leaseUntil || op.leaseUntil <= filter.leaseUntil.$lte)
    );
  };

  t.mock.method(mongoose.connection, "transaction", async (callback) => {
    assert.equal(state.inside, false);
    const snapshot = structuredClone({
      payslip: state.payslip,
      operation: state.operation,
    });
    state.inside = true;
    try {
      return await callback(session);
    } catch (error) {
      Object.assign(state, snapshot);
      throw error;
    } finally {
      state.inside = false;
    }
  });

  t.mock.method(Employee, "findOneAndUpdate", async (filter) => {
    assert.equal(state.inside, true);
    if (
      state.actor &&
      String(filter._id) === String(state.actor._id) &&
      state.actor.role === filter.role &&
      state.actor.status === filter.status
    ) {
      return state.actor;
    }
    return null;
  });

  t.mock.method(Employee, "findById", (id) => {
    const match =
      state.recipient && String(id) === String(state.recipient._id)
        ? state.recipient
        : null;
    return query(match);
  });

  t.mock.method(Payslip, "findOne", (filter) => {
    const doc = state.payslip;
    if (!doc) return query(null);
    const idOk = !filter._id || String(doc._id) === String(filter._id);
    const empOk =
      !filter.employeeId || String(doc.employeeId) === String(filter.employeeId);
    const periodOk =
      (!filter.year || doc.year === filter.year) &&
      (!filter.month || doc.month === filter.month);
    return query(idOk && empOk && periodOk ? doc : null);
  });

  t.mock.method(Payslip, "updateOne", async (filter) => {
    const doc = state.payslip;
    if (!doc || String(doc._id) !== String(filter._id))
      return { matchedCount: 0 };
    if (filter.status && doc.status !== filter.status)
      return { matchedCount: 0 };
    if (
      filter.currentVersion !== undefined &&
      doc.currentVersion !== filter.currentVersion
    )
      return { matchedCount: 0 };
    return { matchedCount: 1 };
  });

  t.mock.method(FileOperation, "create", async ([record]) => {
    assert.equal(state.inside, true);
    if (state.failCreate) throw new Error("recorder unavailable");
    state.operation = structuredClone(record);
  });
  t.mock.method(FileOperation, "findOne", (filter) =>
    query(matches(filter) ? state.operation : null),
  );
  t.mock.method(FileOperation, "find", (filter) => {
    assert.equal(filter.environment, "test");
    return query(state.operation ? [state.operation] : []);
  });
  t.mock.method(FileOperation, "updateOne", async (filter, update) => {
    if (state.failReady && update.$set.state === "ready")
      throw new Error("recorder unavailable");
    if (!matches(filter)) return { matchedCount: 0 };
    Object.assign(state.operation, update.$set);
    if (update.$inc)
      state.operation.attempts =
        (state.operation.attempts ?? 0) + update.$inc.attempts;
    return { matchedCount: 1 };
  });

  const client = getStorageClient();
  t.mock.method(console, "warn", () => {});
  t.mock.method(client.uploader, "upload_stream", (options, callback) => {
    assert.equal(state.inside, false);
    assert.equal(state.operation.state, "uploading");
    state.uploads++;
    const stream = new PassThrough();
    stream.resume();
    stream.on("finish", () =>
      callback(
        state.uploadError ? new Error("remote failure") : null,
        {
          public_id: options.public_id,
          resource_type: "raw",
          type: "authenticated",
          format: "pdf",
          bytes: pdf.length,
          asset_folder: options.asset_folder,
        },
      ),
    );
    return stream;
  });
  t.mock.method(client.uploader, "destroy", (_key, _options, callback) => {
    state.deletes++;
    callback(
      state.failDelete ? new Error("delete failed") : null,
      { result: "ok" },
    );
  });
  t.mock.method(https, "get", (_url, _opts, cb) => {
    const res = new PassThrough();
    res.statusCode = 200;
    res.headers = {
      "content-type": "application/pdf",
      "content-length": String(pdf.length),
    };
    process.nextTick(() => {
      cb(res);
      res.end(pdf);
    });
    return { on() {}, destroy() {} };
  });

  return { state, session };
}

test("FileOperation model validates payslips purpose, actorId, context and PDF constraints", async () => {
  const valid = new FileOperation({
    _id: opId,
    environment: "test",
    module: "payslips",
    requestId: payslipId,
    actorId: adminId,
    employeeId,
    payslipContext: {
      mode: "initial",
      year: 2026,
      month: 11,
      expectedVersion: 0,
      expectedStatus: null,
    },
    file: {
      storageKey: `cld:v1:test:payslip:${opId}`,
      mimeType: "application/pdf",
      sizeBytes: pdf.length,
    },
    state: "uploading",
  });
  await valid.validate();

  const missingActor = new FileOperation({
    ...valid.toObject(),
    actorId: null,
  });
  await assert.rejects(
    () => missingActor.validate(),
    (error) => Boolean(error.errors?.actorId),
  );

  const wrongMime = new FileOperation({
    ...valid.toObject(),
    file: {
      storageKey: `cld:v1:test:payslip:${opId}`,
      mimeType: "image/png",
      sizeBytes: 100,
    },
  });
  await assert.rejects(
    () => wrongMime.validate(),
    (error) => Boolean(error.errors?.file),
  );

  const badContext = new FileOperation({
    ...valid.toObject(),
    payslipContext: {
      mode: "correction",
      year: 2026,
      month: 11,
      expectedVersion: 0,
      expectedStatus: null,
    },
  });
  await assert.rejects(
    () => badContext.validate(),
    (error) => Boolean(error.errors?.payslipContext),
  );
});

test("initial upload separates active Admin from disabled employee, records creation intent, and attaches in transaction", async (t) => {
  const { state } = setupFixture(t, {
    recipient: { _id: employeeId, role: "employee", status: "disabled" },
  });

  const started = await startFileUpload({
    actorId: adminId,
    employeeId,
    module: "payslips",
    payslip: {
      mode: "initial",
      year: 2026,
      month: 11,
      expectedVersion: 0,
      expectedStatus: null,
    },
    buffer: pdf,
  });

  assert.equal(state.uploads, 1);
  assert.equal(state.operation.state, "ready");
  assert.equal(String(state.operation.actorId), adminId);
  assert.equal(String(state.operation.employeeId), employeeId);
  assert.equal(state.operation.payslipContext.mode, "initial");

  // Simulate Payslip creation + confirmFileAttached in one transaction
  state.payslip = makePayslipDoc({
    id: String(started.requestId),
    versions: [
      {
        number: 1,
        file: started.file,
        uploadedBy: adminId,
        uploadedAt: new Date("2026-12-01T10:00:00.000Z"),
        correctionReason: null,
      },
    ],
  });
  await mongoose.connection.transaction(async (session) => {
    await confirmFileAttached({ id: started._id, actorId: adminId, session });
  });
  assert.equal(state.operation.state, "attached");
});

test("upload rejects non-admin actors, ineligible recipients, duplicate periods, and future IST months", async (t) => {
  const { state } = setupFixture(t, {
    actor: { _id: adminId, role: "employee", status: "active" },
  });
  await assert.rejects(
    () =>
      startFileUpload({
        actorId: adminId,
        employeeId,
        module: "payslips",
        payslip: {
          mode: "initial",
          year: 2026,
          month: 11,
          expectedVersion: 0,
          expectedStatus: null,
        },
        buffer: pdf,
      }),
    rejected(403),
  );
  assert.equal(state.uploads, 0);

  state.actor = { _id: adminId, role: "admin", status: "active" };
  state.recipient = { _id: employeeId, role: "employee", status: "pending" };
  await assert.rejects(
    () =>
      startFileUpload({
        actorId: adminId,
        employeeId,
        module: "payslips",
        payslip: {
          mode: "initial",
          year: 2026,
          month: 11,
          expectedVersion: 0,
          expectedStatus: null,
        },
        buffer: pdf,
      }),
    rejected(409),
  );

  state.recipient = { _id: employeeId, role: "employee", status: "active" };
  state.payslip = makePayslipDoc();
  await assert.rejects(
    () =>
      startFileUpload({
        actorId: adminId,
        employeeId,
        module: "payslips",
        payslip: {
          mode: "initial",
          year: 2026,
          month: 11,
          expectedVersion: 0,
          expectedStatus: null,
        },
        buffer: pdf,
      }),
    rejected(409),
  );

  await assert.rejects(
    () =>
      startFileUpload({
        actorId: adminId,
        employeeId,
        module: "payslips",
        payslip: {
          mode: "initial",
          year: 2099,
          month: 1,
          expectedVersion: 0,
          expectedStatus: null,
        },
        buffer: pdf,
      }),
    rejected(400),
  );
});

test("uncertain/failed uploads hold intent without deleting and reconcile safely", async (t) => {
  const { state } = setupFixture(t);
  state.uploadError = true;
  await assert.rejects(
    () =>
      startFileUpload({
        actorId: adminId,
        employeeId,
        module: "payslips",
        payslip: {
          mode: "initial",
          year: 2026,
          month: 11,
          expectedVersion: 0,
          expectedStatus: null,
        },
        buffer: pdf,
      }),
    rejected(502),
  );
  assert.equal(state.operation.state, "unknown");
  assert.equal(state.operation.failure, "upload");
  assert.equal(state.deletes, 0);

  // Uncertain operations cannot be abandoned directly until reconciled
  await assert.rejects(
    () => abandonFileUpload({ id: state.operation._id }),
    rejected(409),
  );

  // Reconcile verifies the file via bounded read and marks it ready
  await reconcileFileUpload({ id: state.operation._id });
  assert.equal(state.operation.state, "ready");
  assert.equal(state.operation.failure, null);

  // Confirmed unused ready initial candidate (never saved to Payslip) can be abandoned & cleaned
  await abandonFileUpload({ id: state.operation._id });
  assert.equal(state.operation.state, "cleanup");
  await processFileCleanup({ id: state.operation._id });
  assert.equal(state.operation.state, "deleted");
  assert.equal(state.deletes, 1);
});

test("retained Payslip versions (including superseded and withdrawn) are never eligible for cleanup", async (t) => {
  const oldOpId = "22222222-2222-4222-8222-222222222222";
  const oldFile = {
    storageKey: `cld:v1:test:payslip:${oldOpId}`,
    mimeType: "application/pdf",
    sizeBytes: pdf.length,
  };
  const payslip = makePayslipDoc({
    status: "withdrawn",
    currentVersion: 2,
    versions: [
      {
        number: 1,
        file: oldFile,
        uploadedBy: adminId,
        uploadedAt: new Date("2026-11-30T10:00:00.000Z"),
        correctionReason: null,
      },
      {
        number: 2,
        file: {
          storageKey: `cld:v1:test:payslip:${opId}`,
          mimeType: "application/pdf",
          sizeBytes: pdf.length,
        },
        uploadedBy: adminId,
        uploadedAt: new Date("2026-12-01T10:00:00.000Z"),
        correctionReason: "Updated figure",
      },
    ],
  });
  const { state } = setupFixture(t, {
    payslip,
    operation: {
      _id: oldOpId,
      environment: "test",
      module: "payslips",
      requestId: payslipId,
      actorId: adminId,
      employeeId,
      payslipContext: {
        mode: "initial",
        year: 2026,
        month: 11,
        expectedVersion: 0,
        expectedStatus: null,
      },
      file: oldFile,
      state: "attached",
      expectedKeys: [],
    },
  });

  // Attached retained version cannot be scheduled for cleanup or abandoned
  await assert.rejects(
    () =>
      mongoose.connection.transaction((session) =>
        scheduleFileCleanup({ id: oldOpId, actorId: adminId, session }),
      ),
    rejected(409),
  );
  await assert.rejects(() => abandonFileUpload({ id: oldOpId }), rejected(409));

  // Even if state were manually forced to cleanup, processFileCleanup refuses because key is in versions[]
  state.operation.state = "cleanup";
  await assert.rejects(
    () => processFileCleanup({ id: oldOpId }),
    rejected(409),
  );
  assert.equal(state.deletes, 0);
});

test("confirmFileAttached rejects mismatched Admin actor and stale correction state", async (t) => {
  const payslip = makePayslipDoc({ currentVersion: 2, status: "published" });
  const { state } = setupFixture(t, {
    payslip,
    operation: {
      _id: opId,
      environment: "test",
      module: "payslips",
      requestId: payslipId,
      actorId: adminId,
      employeeId,
      payslipContext: {
        mode: "correction",
        year: 2026,
        month: 11,
        expectedVersion: 2,
        expectedStatus: "published",
      },
      file: {
        storageKey: `cld:v1:test:payslip:${opId}`,
        mimeType: "application/pdf",
        sizeBytes: pdf.length,
      },
      state: "ready",
      expectedKeys: [],
    },
  });

  // Different Admin cannot hijack another Admin's operation
  await assert.rejects(
    () =>
      mongoose.connection.transaction((session) =>
        confirmFileAttached({ id: opId, actorId: otherAdminId, session }),
      ),
    rejected(404),
  );

  // Without an incremented version in Payslip, correction attach conflicts
  await assert.rejects(
    () =>
      mongoose.connection.transaction((session) =>
        confirmFileAttached({ id: opId, actorId: adminId, session }),
      ),
    rejected(409),
  );
  assert.equal(state.operation.state, "ready");

  // Inspect returns non-deleted payslips operations safely
  const listed = await inspectFileOperations({ id: opId });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].module, "payslips");
});

test("correction attachment requires the exact next current revision and preserves visibility", async (t) => {
  const file = { storageKey: `cld:v1:test:payslip:${opId}`, mimeType: "application/pdf", sizeBytes: pdf.length };
  const { state } = setupFixture(t, {
    payslip: makePayslipDoc({ currentVersion: 2, versions: [{ number: 2, file }] }),
    operation: {
      _id: opId, environment: "test", module: "payslips", requestId: payslipId,
      actorId: adminId, employeeId, file, state: "ready", expectedKeys: [],
      payslipContext: { mode: "correction", year: 2026, month: 11, expectedVersion: 1, expectedStatus: "withdrawn" },
    },
  });
  const attach = () => mongoose.connection.transaction((session) =>
    confirmFileAttached({ id: opId, actorId: adminId, session }));
  await assert.rejects(attach, rejected(409));
  state.operation.payslipContext.expectedStatus = "published";
  state.payslip.currentVersion = 3;
  state.payslip.versions = [{ number: 3, file }];
  await assert.rejects(attach, rejected(409));
  state.payslip.currentVersion = 2;
  state.payslip.versions = [
    { number: 1, file },
    { number: 2, file: { ...file, storageKey: "cld:v1:test:payslip:22222222-2222-4222-8222-222222222222" } },
  ];
  await assert.rejects(attach, rejected(409));
  assert.equal(state.operation.state, "ready");
  assert.equal(state.deletes, 0);
});
