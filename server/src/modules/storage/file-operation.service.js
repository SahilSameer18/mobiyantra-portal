import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import { env } from "../../config/env.js";
import { AppError } from "../../utils/AppError.js";
import { validateFile } from "../../utils/fileValidation.js";
import {
  createPrivateFileMetadata,
  uploadPrivateFile,
  openPrivateFile,
  deletePrivateFile,
} from "../../utils/fileStorage.js";
import { Employee } from "../employees/employee.model.js";
import { Leave } from "../leave/leave.model.js";
import { AssetRequest } from "../assets/asset-request.model.js";
import { FileOperation, operationIdPattern } from "./file-operation.model.js";

const conflict = () =>
  new AppError("File operation conflicts with the request state", 409);
function requireTransaction(session) {
  if (!session?.inTransaction())
    throw new AppError("File reference changes require a transaction", 500);
}
function checkId(id) {
  if (typeof id !== "string" || !operationIdPattern.test(id))
    throw new AppError("Invalid file operation ID", 400);
}
function target(module) {
  if (module === "leave")
    return { Model: Leave, field: "attachment", purpose: "leaveAttachment" };
  if (module === "assets")
    return {
      Model: AssetRequest,
      field: "photos",
      purpose: "assetRequestPhoto",
    };
  throw new AppError("Unsupported file module", 400);
}
async function requestFor(operation, session) {
  const { Model, field } = target(operation.module);
  const request = await Model.findOne({
    _id: operation.requestId,
    employeeId: operation.employeeId,
  })
    .select(`+${field}`)
    .session(session)
    .lean();
  // Missing records are held for investigation, never treated as proof of non-use.
  if (!request) throw new AppError("File request not found", 404);
  if (
    operation.module === "assets" &&
    !["repair", "return"].includes(request.type)
  )
    throw conflict();
  return request;
}
function references(operation, request) {
  return operation.module === "leave"
    ? request.attachment
      ? [request.attachment]
      : []
    : (request.photos ?? []);
}
async function guardOwner(employeeId, session) {
  const employee = await Employee.findOneAndUpdate(
    { _id: employeeId, role: "employee", status: "active" },
    { $inc: { __v: 1 } },
    { session, returnDocument: "after" },
  );
  if (!employee) throw new AppError("Active employee access is required", 403);
}
async function operationFor(id, session) {
  checkId(id);
  const operation = await FileOperation.findOne({
    _id: id,
    environment: env.NODE_ENV,
  })
    .session(session)
    .lean();
  if (!operation) throw new AppError("File operation not found", 404);
  return operation;
}
async function transition(operation, from, state, session, extra = {}) {
  const result = await FileOperation.updateOne(
    { _id: operation._id, environment: env.NODE_ENV, state: { $in: from } },
    { $set: { state, ...extra } },
    { session },
  );
  if (result.matchedCount !== 1) throw conflict();
}

// The module authorizes before multipart intake. This rechecks stored eligibility
// before persisting intent. Never put the provider call in a transaction callback.
export async function startFileUpload(
  { actorId, module, requestId, buffer },
  { signal } = {},
) {
  if (
    !mongoose.isObjectIdOrHexString(actorId) ||
    !mongoose.isObjectIdOrHexString(requestId)
  ) {
    throw new AppError("Invalid employee or request ID", 400);
  }
  const { purpose } = target(module);
  const validated = await validateFile({ purpose, buffer }, { signal });
  const id = randomUUID();
  const file = createPrivateFileMetadata({
    ...validated,
    purpose,
    operationId: id,
  });
  const operation = await mongoose.connection.transaction(async (session) => {
    await guardOwner(actorId, session);
    const identity = { module, requestId, employeeId: actorId };
    const request = await requestFor(identity, session);
    if (request.status !== "pending") throw conflict();
    const expectedKeys = references(identity, request).map(
      (file) => file.storageKey,
    );
    await FileOperation.create(
      [
        {
          _id: id,
          environment: env.NODE_ENV,
          ...identity,
          file,
          expectedKeys,
          state: "uploading",
        },
      ],
      { session },
    );
    return { _id: id, file, expectedKeys };
  });
  try {
    await uploadPrivateFile({ buffer, purpose }, { signal, operationId: id });
  } catch (error) {
    // Recorder failure leaves durable 'uploading' intent. Neither state is deletable.
    try {
      await transition(operation, ["uploading"], "unknown", undefined, {
        failure: "upload",
      });
    } catch {
      /* retain intent */
    }
    throw error;
  }
  // An uncertain acknowledgement is held as uploading/ready, never auto-cleaned.
  await transition(operation, ["uploading"], "ready");
  return operation;
}

// Call AFTER the module's conditional reference write, in that SAME transaction.
// Throwing must abort the caller's transaction. Only a confirmed fresh upload attaches.
export async function confirmFileAttached({ id, actorId, session }) {
  requireTransaction(session);
  const operation = await operationFor(id, session);
  if (String(operation.employeeId) !== String(actorId))
    throw new AppError("File operation not found", 404);
  await guardOwner(actorId, session);
  const request = await requestFor(operation, session);
  const file = references(operation, request).find(
    (file) => file.storageKey === operation.file.storageKey,
  );
  if (
    request.status !== "pending" ||
    !file ||
    file.mimeType !== operation.file.mimeType ||
    file.sizeBytes !== operation.file.sizeBytes
  )
    throw conflict();
  // Also serialize callers that omitted a parent write. Closing the request must conflict.
  const { Model } = target(operation.module);
  const touched = await Model.updateOne(
    { _id: request._id, status: "pending" },
    { $inc: { __v: 1 } },
    { session },
  );
  if (touched.matchedCount !== 1) throw conflict();
  await transition(operation, ["ready"], "attached", session);
}

// After reference removal/replacement, atomically fence the old key against reuse.
// A ready candidate may be abandoned even if the request closed meanwhile.
export async function scheduleFileCleanup({ id, actorId, session }) {
  requireTransaction(session);
  const operation = await operationFor(id, session);
  const request = await requestFor(operation, session);
  if (
    references(operation, request).some(
      (file) => file.storageKey === operation.file.storageKey,
    )
  )
    throw conflict();
  if (operation.state === "attached") {
    if (String(operation.employeeId) !== String(actorId))
      throw new AppError("File operation not found", 404);
    await guardOwner(actorId, session);
    if (request.status !== "pending") throw conflict();
  }
  const { Model } = target(operation.module);
  const touched = await Model.updateOne(
    { _id: request._id, status: request.status },
    { $inc: { __v: 1 } },
    { session },
  );
  if (touched.matchedCount !== 1) throw conflict();
  await transition(operation, ["ready", "attached"], "cleanup", session, {
    failure: null,
  });
}

// An operator may establish that an uncertain upload exists by consuming a full,
// bounded authenticated read. Absence/timeouts do NOT prove a failed upload.
export async function reconcileFileUpload({ id }) {
  const operation = await operationFor(id);
  if (!["uploading", "unknown"].includes(operation.state)) throw conflict();
  const { stream } = await openPrivateFile(operation.file);
  for await (const chunk of stream) {
    /* drain the bounded verification stream */
  }
  await transition(operation, ["uploading", "unknown"], "ready", undefined, {
    failure: null,
  });
}

// Manual abandonment is restricted to confirmed candidates, never attached files.
export async function abandonFileUpload({ id }) {
  return mongoose.connection.transaction(async (session) => {
    const operation = await operationFor(id, session);
    if (operation.state !== "ready") throw conflict();
    await scheduleFileCleanup({ id, session });
  });
}

// Only explicit, exact-ID recovery. No orphan scan, TTL or scheduler.
export async function processFileCleanup({ id }) {
  checkId(id);
  const leaseId = randomUUID();
  const operation = await mongoose.connection.transaction(async (session) => {
    const operation = await operationFor(id, session);
    if (
      operation.state !== "cleanup" &&
      !(
        operation.state === "deleting" &&
        operation.leaseUntil &&
        operation.leaseUntil <= new Date()
      )
    )
      throw conflict();
    const request = await requestFor(operation, session);
    if (
      references(operation, request).some(
        (file) => file.storageKey === operation.file.storageKey,
      )
    )
      throw conflict();
    const result = await FileOperation.updateOne(
      {
        _id: id,
        environment: env.NODE_ENV,
        state: operation.state,
        ...(operation.state === "deleting"
          ? { leaseId: operation.leaseId, leaseUntil: { $lte: new Date() } }
          : {}),
      },
      {
        $set: {
          state: "deleting",
          leaseId,
          leaseUntil: new Date(Date.now() + 60000),
        },
        $inc: { attempts: 1 },
      },
      { session },
    );
    if (result.matchedCount !== 1) throw conflict();
    return operation;
  });
  const filter = {
    _id: id,
    environment: env.NODE_ENV,
    state: "deleting",
    leaseId,
  };
  try {
    const result = await deletePrivateFile(operation.file);
    const saved = await FileOperation.updateOne(filter, {
      $set: {
        state: "deleted",
        failure: null,
        leaseId: null,
        leaseUntil: null,
      },
    });
    if (saved.matchedCount !== 1) throw conflict();
    return result;
  } catch (error) {
    // If remote deletion or its acknowledgement is uncertain, retrying the exact
    // unused key is idempotent. A failed recorder leaves a reclaimable lease.
    try {
      await FileOperation.updateOne(filter, {
        $set: {
          state: "cleanup",
          failure: "delete",
          leaseId: null,
          leaseUntil: null,
        },
      });
    } catch {
      /* retain lease */
    }
    throw error;
  }
}

export async function inspectFileOperations({ id } = {}) {
  if (id !== undefined) checkId(id);
  return FileOperation.find({
    environment: env.NODE_ENV,
    ...(id ? { _id: id } : { state: { $ne: "deleted" } }),
  })
    .select("_id module state failure attempts leaseUntil updatedAt")
    .sort({ updatedAt: 1 })
    .limit(20)
    .lean();
}
