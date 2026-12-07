import mongoose from 'mongoose';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/AppError.js';
import { openPrivateFile } from '../../utils/fileStorage.js';
import { Employee } from '../employees/employee.model.js';
import { FileOperation } from '../storage/file-operation.model.js';
import { startFileUpload, confirmFileAttached, scheduleFileCleanup, abandonFileUpload, processFileCleanup } from '../storage/file-operation.service.js';
import { Leave } from './leave.model.js';

const conflict = () => new AppError('Leave attachment changed or the request is no longer Pending', 409);

// Public file metadata only, after the caller has established request access.
export function serializeLeaveAttachment(file, requestId) {
  return file ? {
    mimeType: file.mimeType, sizeBytes: file.sizeBytes, uploadedAt: file.uploadedAt,
    url: `/api/leave/requests/${requestId}/attachment`,
  } : null;
}

export async function checkLeaveAttachmentAccess({ actorId, requestId, write = false }) {
  if (!mongoose.isObjectIdOrHexString(actorId) || !mongoose.isObjectIdOrHexString(requestId)) {
    throw new AppError('Invalid account or leave request ID', 400);
  }
  const actor = await Employee.findById(actorId).select('role status').lean();
  if (!actor) throw new AppError('Account not found', 404);
  if (actor.status !== 'active' || !['employee', 'admin'].includes(actor.role)
      || (write && actor.role !== 'employee')) throw new AppError('Leave attachment access is not allowed', 403);
  const leave = await Leave.findOne({ _id: requestId, ...(actor.role === 'admin' ? {} : { employeeId: actorId }) })
    .select('employeeId status +attachment').lean();
  if (!leave) throw new AppError('Leave request not found', 404);
  if (write && leave.status !== 'pending') throw conflict();
  return leave;
}

async function lockOwner(actorId, session) {
  // Same target-employee guard as submission, cancellation and Admin decisions.
  const actor = await Employee.findOneAndUpdate({ _id: actorId }, { $inc: { __v: 1 } },
    { session, returnDocument: 'after' }).select('role status');
  if (!actor || actor.status !== 'active' || actor.role !== 'employee') {
    throw new AppError('Active employee access is required', 403);
  }
}

async function queueOldFile({ file, actorId, requestId, session }) {
  const operation = await FileOperation.findOne({
    environment: env.NODE_ENV, module: 'leave', requestId, employeeId: actorId,
    'file.storageKey': file.storageKey, state: 'attached',
  }).select('_id').session(session).lean();
  // Never clear an untracked reference and guess whether its object is unused.
  if (!operation) throw new AppError('Leave attachment recovery record needs reconciliation', 409);
  await scheduleFileCleanup({ id: operation._id, actorId, session });
  return operation._id;
}

function reportDeferred(id) {
  try { console.warn('Leave file cleanup deferred', { operationId: id }); } catch { /* diagnostics only */ }
}
async function cleanupAfterCommit(id) {
  if (!id) return;
  try { await processFileCleanup({ id }); } catch { reportDeferred(id); }
}

export async function putLeaveAttachment({ actorId, requestId, buffer }, { signal } = {}) {
  await checkLeaveAttachmentAccess({ actorId, requestId, write: true });
  const operation = await startFileUpload({ actorId, requestId, module: 'leave', buffer }, { signal });
  let saved;
  try {
    if (signal?.aborted) throw new AppError('File upload was cancelled', 400);
    // Allocate once, outside retry callbacks. Every retry uses the same fresh file.
    const attachment = { ...operation.file, uploadedAt: new Date() };
    saved = await mongoose.connection.transaction(async session => {
      await lockOwner(actorId, session);
      const old = await Leave.findOne({ _id: requestId, employeeId: actorId })
        .select('status +attachment').session(session).lean();
      if (!old) throw new AppError('Leave request not found', 404);
      const expectedKey = operation.expectedKeys[0] ?? null;
      if (old.status !== 'pending' || (old.attachment?.storageKey ?? null) !== expectedKey) throw conflict();
      const updated = await Leave.findOneAndUpdate({
        _id: requestId, employeeId: actorId, status: 'pending', 'attachment.storageKey': expectedKey,
      }, { $set: { attachment } }, { session, returnDocument: 'after', runValidators: true })
        .select('updatedAt +attachment').lean();
      if (!updated) throw conflict();
      await confirmFileAttached({ id: operation._id, actorId, session });
      const cleanupId = old.attachment ? await queueOldFile({ file: old.attachment, actorId, requestId, session }) : null;
      return { attachment: serializeLeaveAttachment(updated.attachment, requestId), cleanupId };
    });
  } catch (error) {
    // This transaction fences late attachment commits on the operation document.
    // If attachment may have committed, current reference/state prevents cleanup.
    try { await abandonFileUpload({ id: operation._id }); } catch { reportDeferred(operation._id); }
    throw error;
  }
  await cleanupAfterCommit(saved.cleanupId);
  return { attachment: saved.attachment };
}

export async function removeLeaveAttachment({ actorId, requestId }) {
  const snapshot = await checkLeaveAttachmentAccess({ actorId, requestId, write: true });
  if (!snapshot.attachment) throw new AppError('Leave attachment not found', 404);
  const cleanupId = await mongoose.connection.transaction(async session => {
    await lockOwner(actorId, session);
    const updated = await Leave.findOneAndUpdate({
      _id: requestId, employeeId: actorId, status: 'pending',
      'attachment.storageKey': snapshot.attachment.storageKey,
    }, { $set: { attachment: null } }, { session, returnDocument: 'after', runValidators: true }).select('_id').lean();
    if (!updated) throw conflict();
    return queueOldFile({ file: snapshot.attachment, actorId, requestId, session });
  });
  // A cleanup outage cannot turn a confirmed reference removal into a failed API.
  await cleanupAfterCommit(cleanupId);
  return { attachment: null };
}

export async function readLeaveAttachment({ actorId, requestId }, { signal } = {}) {
  const leave = await checkLeaveAttachmentAccess({ actorId, requestId });
  if (!leave.attachment) throw new AppError('Leave attachment not found', 404);
  const { storageKey, mimeType, sizeBytes } = leave.attachment;
  return openPrivateFile({ storageKey, mimeType, sizeBytes }, { signal });
}
