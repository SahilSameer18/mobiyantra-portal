import { Router } from "express";
import { AppError } from "../../utils/AppError.js";
import { requireAdmin } from "../../middlewares/authenticate.js";
import {
  applyLeave, getMyLeaveBalance, getMyRequests, getRequestDetails, cancelMyRequest,
  getMonthlyUsage, getAdminRequests, decideRequest, requireWritableAttachment,
  uploadAttachment, downloadAttachment, deleteAttachment,
} from "./leave.controller.js";
import { createSingleFileUpload } from '../../middlewares/upload.js';

export const leaveRouter = Router();

// app.js authenticates before this router; these checks enforce module roles.
const requireEmployeeContext = (req, res, next) => {
  if (req.user.role !== "employee") {
    return next(new AppError("Employee leave access is not allowed", 403));
  }
  next();
};

// GET /api/leave/balance/me: employees read their own paid balance.
leaveRouter.get("/balance/me", requireEmployeeContext, getMyLeaveBalance);

// POST /api/leave/requests: employees submit their own Pending request.
leaveRouter.post("/requests", requireEmployeeContext, applyLeave);

// Keep the static /me route before the dynamic request ID route.
// GET /api/leave/requests/me: employees list only their own requests.
leaveRouter.get("/requests/me", requireEmployeeContext, getMyRequests);

// GET /api/leave/requests: Admins review employee requests.
leaveRouter.get("/requests", requireAdmin, getAdminRequests);

// GET /api/leave/requests/:id: the owner or an Admin reads request details.
leaveRouter.get("/requests/:id", getRequestDetails);

// PUT /api/leave/requests/:id/attachment: Pending owner uploads/replaces one file.
leaveRouter.put('/requests/:id/attachment', requireEmployeeContext, requireWritableAttachment, createSingleFileUpload('leaveAttachment'), uploadAttachment);

// GET /api/leave/requests/:id/attachment: active owner/Admin reads retained evidence.
leaveRouter.get('/requests/:id/attachment', downloadAttachment);

// DELETE /api/leave/requests/:id/attachment: Pending owner removes the current file.
leaveRouter.delete('/requests/:id/attachment', requireEmployeeContext, deleteAttachment);

// PATCH /api/leave/requests/:id/decision: Admins approve or reject Pending requests.
leaveRouter.patch("/requests/:id/decision", requireAdmin, decideRequest);

// PATCH /api/leave/requests/:id/cancel: employees cancel their own Pending requests.
leaveRouter.patch("/requests/:id/cancel", requireEmployeeContext, cancelMyRequest);

// GET /api/leave/usage/me: employees read their own monthly paid usage.
leaveRouter.get("/usage/me", requireEmployeeContext, getMonthlyUsage);
