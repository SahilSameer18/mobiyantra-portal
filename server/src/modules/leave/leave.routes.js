import { Router } from "express";
import { AppError } from "../../utils/AppError.js";
import { applyLeave, getMyLeaveBalance, getMyRequests, getRequestDetails, cancelMyRequest, getMonthlyUsage, getAdminRequests, decideRequest } from "./leave.controller.js";

export const leaveRouter = Router();

// A's real authentication must run BEFORE this router is mounted.
// This checks the expected context; it does not verify a JWT itself.
const requireEmployeeContext = (req, res, next) => {
  if (!req.user?.id) return next(new AppError("Authentication required", 401));
  if (req.user.role !== "employee") {
    return next(new AppError("Employee leave access is not allowed", 403));
  }
  next();
};

const requireAdminContext = (req, res, next) => {
  if (!req.user?.id) return next(new AppError("Authentication required", 401));
  if (req.user.role !== "admin") return next(new AppError("Admin leave access is not allowed", 403));
  next();
};

const requireRequestContext = (req, res, next) => {
  if (!req.user?.id) return next(new AppError("Authentication required", 401));
  if (!["employee", "admin"].includes(req.user.role)) return next(new AppError("Leave access is not allowed", 403));
  next();
};

leaveRouter.get("/balance/me", requireEmployeeContext, getMyLeaveBalance);
leaveRouter.post("/requests", requireEmployeeContext, applyLeave);
// Keep the static /me route before the dynamic request ID route.
leaveRouter.get("/requests/me", requireEmployeeContext, getMyRequests);
leaveRouter.get("/requests", requireAdminContext, getAdminRequests);
leaveRouter.get("/requests/:id", requireRequestContext, getRequestDetails);
leaveRouter.patch("/requests/:id/decision", requireAdminContext, decideRequest);
leaveRouter.patch("/requests/:id/cancel", requireEmployeeContext, cancelMyRequest);
leaveRouter.get("/usage/me", requireEmployeeContext, getMonthlyUsage);
