import { Router } from "express";
import { AppError } from "../../utils/AppError.js";
import { getHolidayList, addHoliday, editHoliday, removeHoliday } from "./holiday.controller.js";

export const holidayRouter = Router();

// Real authentication must run before mounting this router; these are context checks.
const requireHolidayContext = (req, res, next) => {
  if (!req.user?.id) return next(new AppError("Authentication required", 401));
  if (!["employee", "admin"].includes(req.user.role)) {
    return next(new AppError("Holiday access is not allowed", 403));
  }
  next();
};

const requireAdminContext = (req, res, next) => {
  if (!req.user?.id) return next(new AppError("Authentication required", 401));
  if (req.user.role !== "admin") return next(new AppError("Admin access is required", 403));
  next();
};

// GET /api/holidays: active employees and Admins can view the shared holiday list.
holidayRouter.get("/", requireHolidayContext, getHolidayList);

// POST /api/holidays: only an active Admin can add a holiday and its closure flag.
holidayRouter.post("/", requireAdminContext, addHoliday);

// PATCH /api/holidays/:id: only an active Admin can edit the supplied holiday fields.
holidayRouter.patch("/:id", requireAdminContext, editHoliday);

// DELETE /api/holidays/:id: only an active Admin can delete this holiday record.
holidayRouter.delete("/:id", requireAdminContext, removeHoliday);
