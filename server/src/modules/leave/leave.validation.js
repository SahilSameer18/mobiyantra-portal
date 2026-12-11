import { z } from "zod";
import { AppError } from "../../utils/AppError.js";
import { validateLeaveDates } from "./leave.dates.js";
import { getTodayIST, isDateOnly } from "../../utils/dates.js";

const leaveRequestSchema = z.object({
  type: z.enum(["paid", "permission"]),
  startDate: z.string(),
  endDate: z.string(),
  reason: z.string().trim().min(1, "Reason is required").max(1000),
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

export const parseAdminLeaveListQuery = (input = {}) => {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new AppError("Invalid leave filters", 400);
  }
  const { employeeId, ...query } = input;
  if (employeeId !== undefined &&
      (typeof employeeId !== "string" || !/^[a-f\d]{24}$/i.test(employeeId))) {
    throw new AppError("Invalid employee filter", 400);
  }
  return { ...parseLeaveListQuery(query), employeeId };
};

const leaveUsageSchema = z.object({
  year: z.coerce.number().int().min(1).max(9999).optional(),
}).strict();

const leaveDecisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  remark: z.string().trim().max(1000).nullable().optional(),
}).strict();

export const parseLeaveDecision = (input) => {
  const result = leaveDecisionSchema.safeParse(input);
  if (!result.success) {
    throw new AppError("Provide an approved or rejected decision and an optional remark", 400);
  }
  return { decision: result.data.decision, remark: result.data.remark || null };
};

const leaveDecisionEmailSchema = z.object({
  to: z.email(),
  fullName: z.string().trim().min(1).max(200).nullable(),
  status: z.enum(['approved', 'rejected']),
  type: z.enum(['paid', 'permission']),
  startDate: z.string().refine(isDateOnly),
  endDate: z.string().refine(isDateOnly),
  days: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  decidedAt: z.date(),
  remark: z.string().max(1000).nullable(),
  portalUrl: z.url().refine(value => {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      && url.pathname === '/' && !url.search && !url.hash;
  }),
}).strict();

export const parseLeaveDecisionEmail = input => {
  const result = leaveDecisionEmailSchema.safeParse(input);
  if (!result.success || result.data.startDate > result.data.endDate) {
    throw new AppError('Leave email details need reconciliation', 409);
  }
  return result.data;
};

export const parseLeaveUsageQuery = (input = {}) => {
  if (Object.values(input ?? {}).some((value) => typeof value !== "string")) {
    throw new AppError("Usage filters must be single text values", 400);
  }
  const result = leaveUsageSchema.safeParse(input);
  if (!result.success) throw new AppError("Enter a valid usage year", 400);
  return result.data.year ?? Number(getTodayIST().slice(0, 4));
};

const calendarSnapshotSchema = z.object({
  version: z.literal(1),
  departmentId: z.string().regex(/^[a-f\d]{24}$/i),
  workingDays: z.array(z.number().int().min(1).max(7)).min(1).max(7),
  officeClosedDates: z.array(z.string().refine(isDateOnly)),
  capturedAt: z.date(),
}).strict();

export const parseCalendarSnapshot = (snapshot, { startDate, endDate }) => {
  const plain = snapshot?.toObject ? snapshot.toObject() : snapshot;
  const result = calendarSnapshotSchema.safeParse(plain && {
    ...plain, departmentId: String(plain.departmentId),
  });
  if (!result.success) throw new AppError("Leave calendar snapshot needs reconciliation", 409);
  const data = result.data;
  if (new Set(data.workingDays).size !== data.workingDays.length
      || new Set(data.officeClosedDates).size !== data.officeClosedDates.length
      || data.officeClosedDates.some(date => date < startDate || date > endDate)) {
    throw new AppError("Leave calendar snapshot needs reconciliation", 409);
  }
  return data;
};

const sharedLeaveRangeSchema = z.object({
  from: z.string().refine(isDateOnly),
  to: z.string().refine(isDateOnly),
}).strict();

export const LEAVE_REPORT_MAX_ROWS = 5000;

const leaveReportScopeSchema = sharedLeaveRangeSchema.extend({
  type: z.enum(['paid', 'permission']).optional(),
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(),
}).strict();

export const parseLeaveReportScope = input => {
  const result = leaveReportScopeSchema.safeParse(input);
  if (!result.success) throw new AppError('Invalid Leave report filters', 400);
  parseCalendarLeaveRange({ from: result.data.from, to: result.data.to }, { label: 'Report' });
  return result.data;
};

const storedReportRequestSchema = z.object({
  _id: z.string().regex(/^[a-f\d]{24}$/i),
  type: z.enum(['paid', 'permission']),
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled']),
  startDate: z.string().refine(isDateOnly),
  endDate: z.string().refine(isDateOnly),
  days: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  createdAt: z.date(),
});

export const validateLeaveReportRecord = leave => {
  const result = storedReportRequestSchema.safeParse({ ...leave, _id: String(leave._id) });
  if (!result.success || result.data.startDate > result.data.endDate) {
    throw new AppError('Leave report records need reconciliation', 409);
  }
};

export const parseSharedLeaveRange = (input) => {
  const result = sharedLeaveRangeSchema.safeParse(input);
  if (!result.success || result.data.from > result.data.to) {
    throw new AppError("Provide a valid inclusive Leave date range", 400);
  }
  return result.data;
};

export const parseCalendarLeaveRange = (input, { label = 'Calendar' } = {}) => {
  const range = parseSharedLeaveRange(input);
  const span = (Date.parse(`${range.to}T00:00:00.000Z`)
    - Date.parse(`${range.from}T00:00:00.000Z`)) / 86400000 + 1;
  // Calendar expands individual dates; summaries/history do not need this bound.
  if (span > 366) throw new AppError(`${label} range cannot exceed 366 days`, 400);
  return range;
};

export const parseSharedLeaveHistory = (input) => {
  const result = sharedLeaveRangeSchema.extend({
    status: z.enum(["pending", "approved", "rejected", "cancelled"]).optional(),
    page: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(1),
    limit: z.number().int().min(1).max(100).default(20),
  }).strict().safeParse(input);
  if (!result.success) throw new AppError("Invalid shared Leave history filters", 400);
  parseSharedLeaveRange({ from: result.data.from, to: result.data.to });
  if (!Number.isSafeInteger((result.data.page - 1) * result.data.limit)) {
    throw new AppError("Requested page is too large", 400);
  }
  return result.data;
};
