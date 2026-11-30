import { Router } from "express";
import { AppError } from "../../utils/AppError.js";
import { applyLeave, getMyLeaveBalance, getMyRequests, getMyRequestDetails, cancelMyRequest, getMonthlyUsage } from "./leave.controller.js";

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

leaveRouter.get("/balance/me", requireEmployeeContext, getMyLeaveBalance);
leaveRouter.post("/requests", requireEmployeeContext, applyLeave);
// Keep the static /me route before the dynamic request ID route.
leaveRouter.get("/requests/me", requireEmployeeContext, getMyRequests);
leaveRouter.get("/requests/:id", requireEmployeeContext, getMyRequestDetails);
leaveRouter.patch("/requests/:id/cancel", requireEmployeeContext, cancelMyRequest);
leaveRouter.get("/usage/me", requireEmployeeContext, getMonthlyUsage);
