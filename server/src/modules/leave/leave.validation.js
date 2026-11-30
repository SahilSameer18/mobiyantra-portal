import { z } from "zod";
import { AppError } from "../../utils/AppError.js";
import { validateLeaveDates } from "./leave.dates.js";
import { getTodayIST, isDateOnly } from "../../utils/dates.js";

const leaveRequestSchema = z.object({
  type: z.enum(["paid", "permission"]),
  startDate: z.string(),
  endDate: z.string(),
  reason: z.string().trim().min(1, "Reason is required"),
}).strict();

export const parseLeaveRequest = (input) => {
  const result = leaveRequestSchema.safeParse(input);
  if (!result.success) {
    const errors = result.error.issues.map((issue) => ({
      field: issue.path.join(".") || "body",
      message: issue.message,
    }));
    throw new AppError("Invalid leave request", 400, errors);
  }

  validateLeaveDates(result.data);
  return result.data;
};

const leaveListSchema = z.object({
  status: z.enum(["pending", "approved", "rejected", "cancelled"]).optional(),
  type: z.enum(["paid", "permission"]).optional(),
  search: z.string().trim().max(200).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  sortBy: z.enum(["date", "status"]).default("date"),
  page: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
}).strict();

export const parseLeaveListQuery = (input = {}) => {
  // HTTP filters must be single values, not arrays or database operators.
  if (Object.values(input ?? {}).some((value) => typeof value !== "string")) {
    throw new AppError("Leave filters must be single text values", 400);
  }
  const result = leaveListSchema.safeParse(input);
  if (!result.success) {
    const errors = result.error.issues.map((issue) => ({
      field: issue.path.join(".") || "query",
      message: issue.message,
    }));
    throw new AppError("Invalid leave filters", 400, errors);
  }

  const { from, to, page, limit } = result.data;
  if ((from !== undefined && !isDateOnly(from)) || (to !== undefined && !isDateOnly(to))) {
    throw new AppError("Enter valid filter dates (YYYY-MM-DD)", 400);
  }
  if (from && to && from > to) {
    throw new AppError("Filter end date cannot be before start date", 400);
  }
  if (!Number.isSafeInteger((page - 1) * limit)) {
    throw new AppError("Requested page is too large", 400);
  }
  return result.data;
};

const leaveUsageSchema = z.object({
  year: z.coerce.number().int().min(1).max(9999).optional(),
}).strict();

export const parseLeaveUsageQuery = (input = {}) => {
  if (Object.values(input ?? {}).some((value) => typeof value !== "string")) {
    throw new AppError("Usage filters must be single text values", 400);
  }
  const result = leaveUsageSchema.safeParse(input);
  if (!result.success) throw new AppError("Enter a valid usage year", 400);
  return result.data.year ?? Number(getTodayIST().slice(0, 4));
};
