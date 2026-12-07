import { Router } from "express";
import { AppError } from "../../utils/AppError.js";
import { requireAdmin } from "../../middlewares/authenticate.js";
import { createSingleFileUpload } from "../../middlewares/upload.js";
import {
  downloadPayslipFileHandler,
  getPayslipDetailsHandler,
  listAdminPayslipsHandler,
  listMyPayslipsHandler,
  publishPayslipHandler,
  correctPayslipHandler,
  withdrawPayslipHandler,
  republishPayslipHandler,
} from "./payslip.controller.js";

export const payslipRouter = Router();

// app.js authenticates before this router; these checks enforce module roles.
const requireEmployeeContext = (req, res, next) => {
  if (req.user.role !== "employee") {
    return next(new AppError("Employee payslip access is not allowed", 403));
  }
  next();
};

// POST /api/payslips: Active Admin publishes one monthly PDF for an employee.
payslipRouter.post(
  "/",
  requireAdmin,
  createSingleFileUpload("payslip", {
    allowedFields: ["employeeId", "year", "month"],
  }),
  publishPayslipHandler,
);

// Keep static /me before dynamic /:id routes.
// GET /api/payslips/me: Active employee lists their own published latest payslips.
payslipRouter.get("/me", requireEmployeeContext, listMyPayslipsHandler);

// GET /api/payslips: Active Admin lists payslips with filters and pagination.
payslipRouter.get("/", requireAdmin, listAdminPayslipsHandler);

// GET /api/payslips/:id: Active owner reads current published metadata; Admin reads bounded history.
payslipRouter.get("/:id", getPayslipDetailsHandler);

// GET /api/payslips/:id/file: Active owner reads latest published PDF; Admin may select a retained version.
payslipRouter.get("/:id/file", downloadPayslipFileHandler);

// PUT /api/payslips/:id/file: Active Admin corrects a PDF with a required reason.
payslipRouter.put(
  "/:id/file",
  requireAdmin,
  createSingleFileUpload("payslip", { allowedFields: ["correctionReason"] }),
  correctPayslipHandler,
);

// PATCH /api/payslips/:id/withdraw: Active Admin hides a published document, retaining history.
payslipRouter.patch("/:id/withdraw", requireAdmin, withdrawPayslipHandler);

// PATCH /api/payslips/:id/publish: Active Admin restores a withdrawn document's latest PDF.
payslipRouter.patch("/:id/publish", requireAdmin, republishPayslipHandler);
