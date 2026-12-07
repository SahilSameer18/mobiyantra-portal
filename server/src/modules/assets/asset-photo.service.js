import mongoose from "mongoose";
import { env } from "../../config/env.js";
import { AppError } from "../../utils/AppError.js";
import { openPrivateFile } from "../../utils/fileStorage.js";
import { Employee } from "../employees/employee.model.js";
import { FileOperation } from "../storage/file-operation.model.js";
import {
  startFileUpload,
  confirmFileAttached,
  scheduleFileCleanup,
  abandonFileUpload,
  processFileCleanup,
} from "../storage/file-operation.service.js";
import { AssetRequest } from "./asset-request.model.js";

const conflict = () =>
  new AppError(
    "Request photos changed, the limit was reached, or the request is no longer Pending",
    409,
  );
const supportedTypes = ["repair", "return"];
const findPhoto = (request, id) =>
  (request.photos ?? []).find((photo) => String(photo._id) === String(id));

// Only call after establishing access to this request; never serialize provider keys.
export const serializeRequestPhotos = (photos = [], requestId) =>
  photos.map((photo) => ({
    _id: photo._id,
    mimeType: photo.mimeType,
    sizeBytes: photo.sizeBytes,
    uploadedAt: photo.uploadedAt,
    url: `/api/assets/requests/${requestId}/photos/${photo._id}`,
  }));

export async function checkAssetPhotoAccess({
  actorId,
  requestId,
  photoId,
  write = false,
}) {
  if (
    !mongoose.isObjectIdOrHexString(actorId) ||
    !mongoose.isObjectIdOrHexString(requestId) ||
    (photoId !== undefined && !mongoose.isObjectIdOrHexString(photoId))
  )
    throw new AppError("Invalid account, request or photo ID", 400);
  const actor = await Employee.findById(actorId).select("role status").lean();
  if (!actor) throw new AppError("Account not found", 404);
  if (
    actor.status !== "active" ||
    !["employee", "admin"].includes(actor.role) ||
    (write && actor.role !== "employee")
  ) {
    throw new AppError("Request photo access is not allowed", 403);
  }
  const request = await AssetRequest.findOne({
    _id: requestId,
    ...(actor.role === "admin" ? {} : { employeeId: actorId }),
  })
    .select("employeeId type status assetId assignmentId +photos")
    .lean();
  if (!request) throw new AppError("Equipment request not found", 404);
  if (!supportedTypes.includes(request.type))
    throw new AppError("Only repair/return requests support photos", 409);
  if (write && request.status !== "pending") throw conflict();
  if (photoId !== undefined && !findPhoto(request, photoId))
    throw new AppError("Request photo not found", 404);
  if (write && photoId === undefined && (request.photos ?? []).length >= 2)
    throw conflict();
  return request;
}

async function lockOwner(actorId, session) {
  const employee = await Employee.findOneAndUpdate(
    { _id: actorId },
    { $inc: { __v: 1 } },
    { session, returnDocument: "after" },
  ).select("role status");
  if (!employee || employee.role !== "employee" || employee.status !== "active")
    throw new AppError("Active employee access is required", 403);
}

async function queueOldPhoto({ photo, actorId, requestId, session }) {
  const operation = await FileOperation.findOne({
    environment: env.NODE_ENV,
    module: "assets",
    requestId,
    employeeId: actorId,
    "file.storageKey": photo.storageKey,
    state: "attached",
  })
    .select("_id")
    .session(session)
    .lean();
  if (!operation)
    throw new AppError(
      "Request photo recovery record needs reconciliation",
      409,
    );
  await scheduleFileCleanup({ id: operation._id, actorId, session });
  return operation._id;
}
function reportDeferred(id) {
  try {
    console.warn("Asset photo cleanup deferred", { operationId: id });
  } catch {
    /* diagnostics only */
  }
}
async function cleanupAfterCommit(id) {
  if (id)
    try {
      await processFileCleanup({ id });
    } catch {
      reportDeferred(id);
    }
}

// photoId is absent for add, present for replacement. It is never client file metadata.
export async function saveAssetPhoto(
  { actorId, requestId, photoId, buffer },
  { signal } = {},
) {
  const snapshot = await checkAssetPhotoAccess({
    actorId,
    requestId,
    photoId,
    write: true,
  });
  const oldPhoto = photoId === undefined ? null : findPhoto(snapshot, photoId);
  const operation = await startFileUpload(
    { actorId, requestId, module: "assets", buffer },
    { signal },
  );
  const photo = {
    ...operation.file,
    _id: oldPhoto?._id ?? new mongoose.Types.ObjectId(),
    uploadedAt: new Date(),
  };
  let saved;
  try {
    if (signal?.aborted) throw new AppError("Photo upload was cancelled", 400);
    saved = await mongoose.connection.transaction(async (session) => {
      await lockOwner(actorId, session);
      const filter = {
        _id: requestId,
        employeeId: actorId,
        status: "pending",
        type: { $in: supportedTypes },
      };
      // Database predicate, not just an earlier JS count: simultaneous adds cannot exceed two.
      if (oldPhoto)
        filter.photos = {
          $elemMatch: { _id: oldPhoto._id, storageKey: oldPhoto.storageKey },
        };
      else filter.$expr = { $lt: [{ $size: { $ifNull: ["$photos", []] } }, 2] };
      const updated = await AssetRequest.findOneAndUpdate(
        filter,
        oldPhoto
          ? { $set: { "photos.$": photo } }
          : { $push: { photos: photo } },
        { session, returnDocument: "after", runValidators: true, context: "query" },
      )
        .select("+photos")
        .lean();
      if (!updated) throw conflict();
      await confirmFileAttached({ id: operation._id, actorId, session });
      const cleanupId = oldPhoto
        ? await queueOldPhoto({ photo: oldPhoto, actorId, requestId, session })
        : null;
      return {
        photos: serializeRequestPhotos(updated.photos, requestId),
        cleanupId,
      };
    });
  } catch (error) {
    // Fencing the operation document also protects candidates with uncertain commit outcomes.
    try {
      await abandonFileUpload({ id: operation._id });
    } catch {
      reportDeferred(operation._id);
    }
    throw error;
  }
  await cleanupAfterCommit(saved.cleanupId);
  return { photos: saved.photos };
}

export async function removeAssetPhoto({ actorId, requestId, photoId }) {
  const snapshot = await checkAssetPhotoAccess({
    actorId,
    requestId,
    photoId,
    write: true,
  });
  const photo = findPhoto(snapshot, photoId);
  const saved = await mongoose.connection.transaction(async (session) => {
    await lockOwner(actorId, session);
    const updated = await AssetRequest.findOneAndUpdate(
      {
        _id: requestId,
        employeeId: actorId,
        status: "pending",
        type: { $in: supportedTypes },
        photos: {
          $elemMatch: { _id: photo._id, storageKey: photo.storageKey },
        },
      },
      { $pull: { photos: { _id: photo._id, storageKey: photo.storageKey } } },
      { session, returnDocument: "after", runValidators: true, context: "query" },
    )
      .select("+photos")
      .lean();
    if (!updated) throw conflict();
    const cleanupId = await queueOldPhoto({
      photo,
      actorId,
      requestId,
      session,
    });
    return {
      photos: serializeRequestPhotos(updated.photos, requestId),
      cleanupId,
    };
  });
  await cleanupAfterCommit(saved.cleanupId);
  return { photos: saved.photos };
}

export async function readAssetPhoto(
  { actorId, requestId, photoId },
  { signal } = {},
) {
  const request = await checkAssetPhotoAccess({ actorId, requestId, photoId });
  const { storageKey, mimeType, sizeBytes } = findPhoto(request, photoId);
  return openPrivateFile({ storageKey, mimeType, sizeBytes }, { signal });
}
