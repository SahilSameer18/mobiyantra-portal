import {
  createLeaveRequest,
  getLeaveBalance,
  getMyLeaveRequests,
  getLeaveRequest,
  getAdminLeaveRequests,
  cancelMyLeaveRequest,
  getMyMonthlyUsage,
  decideLeaveRequest,
} from "./leave.service.js";
import {
  checkLeaveAttachmentAccess,
  putLeaveAttachment,
  readLeaveAttachment,
  removeLeaveAttachment,
} from "./leave-attachment.service.js";
import { AppError } from "../../utils/AppError.js";

function validateAttachmentRequest(req, { remove = false } = {}) {
  const hasBody = Boolean(req.get('Transfer-Encoding')) || Number(req.get('Content-Length') ?? 0) > 0;
  if (
    Object.keys(req.query).length ||
    (remove && hasBody && req.body === undefined) ||
    (remove &&
      req.body !== undefined &&
      (!req.body ||
        typeof req.body !== "object" ||
        Array.isArray(req.body) ||
        Object.keys(req.body).length))
  ) {
    throw new AppError(
      "Leave attachment requests do not accept extra fields",
      400,
    );
  }
}

// Runs before multipart parsing; rejects inaccessible/closed requests without bytes.
export const requireWritableAttachment = async (req, res, next) => {
  validateAttachmentRequest(req);
  await checkLeaveAttachmentAccess({
    actorId: req.user.id,
    requestId: req.params.id,
    write: true,
  });
  next();
};

export const uploadAttachment = async (req, res) => {
  const abort = new AbortController();
  res.once("close", () => abort.abort());
  const result = await putLeaveAttachment(
    {
      actorId: req.user.id,
      requestId: req.params.id,
      buffer: req.uploadedFile.buffer,
    },
    { signal: abort.signal },
  );
  if (!res.destroyed)
    res.json({
      success: true,
      message: "Leave attachment saved",
      data: result,
    });
};

export const deleteAttachment = async (req, res) => {
  validateAttachmentRequest(req, { remove: true });
  const result = await removeLeaveAttachment({
    actorId: req.user.id,
    requestId: req.params.id,
  });
  res.json({
    success: true,
    message: "Leave attachment removed",
    data: result,
  });
};

export const downloadAttachment = async (req, res, next) => {
  validateAttachmentRequest(req);
  const abort = new AbortController();
  res.once("close", () => abort.abort());
  try {
    const file = await readLeaveAttachment(
      { actorId: req.user.id, requestId: req.params.id },
      { signal: abort.signal },
    );
    if (file.stream.errored) throw file.stream.errored;
    const pdf = file.mimeType === "application/pdf";
    const extension = pdf
      ? "pdf"
      : file.mimeType === "image/jpeg"
        ? "jpg"
        : "png";
    res.set({
      "Content-Type": file.mimeType,
      "Content-Length": String(file.sizeBytes),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": `${pdf ? "attachment" : "inline"}; filename="leave-attachment.${extension}"`,
    });
    file.stream.once("error", (error) => {
      if (res.destroyed) return;
      if (!res.headersSent)
        for (const header of [
          "Content-Type",
          "Content-Length",
          "Content-Disposition",
        ])
          res.removeHeader(header);
      next(error);
    });
    file.stream.pipe(res);
  } catch (error) {
    if (!res.destroyed) next(error);
  }
};

export const getMyLeaveBalance = async (req, res) => {
  // Use the authenticated account, never an employee ID supplied by the client.
  const balance = await getLeaveBalance({ employeeId: req.user.id });
  res.json({
    success: true,
    message: "Leave balance retrieved",
    data: balance,
  });
};

export const applyLeave = async (req, res) => {
  const leave = await createLeaveRequest({
    employeeId: req.user.id,
    input: req.body,
  });
  res.status(201).json({
    success: true,
    message: "Leave request submitted",
    data: leave,
  });
};

export const getMyRequests = async (req, res) => {
  const result = await getMyLeaveRequests({
    employeeId: req.user.id,
    query: req.query,
  });
  res.json({
    success: true,
    message: "Leave requests retrieved",
    data: result.items,
    counts: result.counts,
    pagination: result.pagination,
  });
};

export const getRequestDetails = async (req, res) => {
  const leave = await getLeaveRequest({
    actorId: req.user.id,
    requestId: req.params.id,
  });
  res.json({
    success: true,
    message: "Leave request retrieved",
    data: leave,
  });
};

export const cancelMyRequest = async (req, res) => {
  const leave = await cancelMyLeaveRequest({
    employeeId: req.user.id,
    requestId: req.params.id,
  });
  res.json({ success: true, message: "Leave request cancelled", data: leave });
};

export const getMonthlyUsage = async (req, res) => {
  const usage = await getMyMonthlyUsage({
    employeeId: req.user.id,
    query: req.query,
  });
  res.json({
    success: true,
    message: "Monthly leave usage retrieved",
    data: usage,
  });
};

export const getAdminRequests = async (req, res) => {
  const result = await getAdminLeaveRequests({
    actorId: req.user.id,
    query: req.query,
  });
  res.json({
    success: true,
    message: "Leave requests retrieved",
    data: result.items,
    counts: result.counts,
    pagination: result.pagination,
  });
};

export const decideRequest = async (req, res) => {
  const leave = await decideLeaveRequest({
    actorId: req.user.id,
    requestId: req.params.id,
    input: req.body,
  });
  res.json({
    success: true,
    message: "Leave request decision saved",
    data: leave,
  });
};
