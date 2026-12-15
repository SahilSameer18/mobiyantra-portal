import mongoose from "mongoose";
import { Employee } from "../employees/employee.model.js";
import { listCalendarEmployees } from "../employees/employee.service.js";
import { Leave } from "./leave.model.js";
import {
  calculateLeaveBalance,
  calculateMonthlyUsage,
  createCalendarSnapshot,
  assertUnchangedLeaveDates,
  countLeaveDaysInRange,
  getLeaveDatesInRange,
  getLeaveCalendar,
} from "./leave.calculations.js";
import { AppError } from "../../utils/AppError.js";
import { countWorkingDays } from "../../utils/workingDays.js";
import {
  parseLeaveListQuery,
  parseLeaveRequest,
  parseLeaveUsageQuery,
  parseAdminLeaveListQuery,
  parseLeaveDecision,
  parseSharedLeaveRange,
  parseSharedLeaveHistory,
  parseCalendarLeaveRange,
  parseLeaveReportScope,
  validateLeaveReportRecord,
  LEAVE_REPORT_MAX_ROWS,
} from "./leave.validation.js";
import { isDateOnly, getTodayIST } from "../../utils/dates.js";
import { serializeLeaveAttachment } from "./leave-attachment.service.js";

const loadLeaveCalendar = async (departmentId, range, session) => {
  const { Department, Holiday } = mongoose.models;
  if (!Department || !Holiday)
    throw new AppError(
      "Department and holiday calendar setup is not ready",
      503,
    );
  const department = await Department.findById(departmentId)
    .select("workingDays")
    .session(session);
  if (!department)
    throw new AppError("Employee department is not configured", 409);
  const holidays = await Holiday.find({
    officeClosed: true,
    date: { $gte: range.startDate, $lte: range.endDate },
  })
    .select("date")
    .session(session);
  return createCalendarSnapshot({
    departmentId,
    workingDays: department.workingDays,
    officeClosedDates: holidays.map((holiday) => holiday.date),
    startDate: range.startDate,
    endDate: range.endDate,
  });
};

const authorizeLeaveHistory = async (
  actorId,
  employeeId,
  { session, report = false } = {},
) => {
  if (
    !mongoose.isObjectIdOrHexString(actorId) ||
    !mongoose.isObjectIdOrHexString(employeeId)
  ) {
    throw new AppError("Invalid account or employee ID", 400);
  }
  const fields = report ? "role status fullName joinDate" : "role status";
  const actorQuery = Employee.findById(actorId).select(fields);
  if (session) actorQuery.session(session);
  const actor = await actorQuery;
  if (!actor) throw new AppError("Account not found", 404);
  if (
    actor.status !== "active" ||
    !["employee", "admin"].includes(actor.role)
  ) {
    throw new AppError("Leave access is not allowed", 403);
  }
  const ownHistory = new mongoose.Types.ObjectId(actorId).equals(employeeId);
  if (actor.role !== "admin" && !ownHistory) {
    throw new AppError("Leave history access is not allowed", 403);
  }
  let target = actor;
  if (!ownHistory) {
    const targetQuery = Employee.findById(employeeId).select(fields);
    if (session) targetQuery.session(session);
    target = await targetQuery;
  }
  if (!target || target.role !== "employee")
    throw new AppError("Employee not found", 404);
  // An active Admin may inspect retained history for disabled employee accounts.
  return target;
};

const overlappingLeaveFilter = (employeeId, { from, to }) => ({
  employeeId: new mongoose.Types.ObjectId(employeeId),
  startDate: { $lte: to },
  endDate: { $gte: from },
});

// Internal source for Reports/Dashboard; these totals are not a paid balance.
export const getLeaveSummary = async ({ actorId, employeeId, from, to }) => {
  const range = parseSharedLeaveRange({ from, to });
  await authorizeLeaveHistory(actorId, employeeId);
  const requests = await Leave.find(overlappingLeaveFilter(employeeId, range))
    .select("type status startDate endDate days +calendarSnapshot")
    .lean();
  const summary = {
    ...range,
    totalRequests: requests.length,
    approved: 0,
    pending: 0,
    rejected: 0,
    cancelled: 0,
    paidApprovedDays: 0,
    permissionApprovedDays: 0,
  };
  for (const leave of requests) {
    if (
      !["approved", "pending", "rejected", "cancelled"].includes(
        leave.status,
      ) ||
      !["paid", "permission"].includes(leave.type)
    ) {
      throw new AppError("Leave type/status needs reconciliation", 409);
    }
    summary[leave.status] += 1;
    if (leave.status === "approved") {
      const field =
        leave.type === "paid" ? "paidApprovedDays" : "permissionApprovedDays";
      summary[field] += countLeaveDaysInRange({ leave, ...range });
      if (!Number.isSafeInteger(summary[field]))
        throw new AppError("Leave totals need reconciliation", 409);
    }
  }
  return summary;
};

// Internal minimal history; private reasons/documents stay in the existing detail APIs.
export const listEmployeeLeaveRequests = async ({
  actorId,
  employeeId,
  ...input
}) => {
  const filters = parseSharedLeaveHistory(input);
  await authorizeLeaveHistory(actorId, employeeId);
  return listLeaveRequests(filters, employeeId, false, true);
};

// Internal Calendar source: authorized identities and Approved counted dates only.
export const listCalendarLeave = async (
  { viewerId, from, to },
  { session, maxEmployees, maxRequests, maxEntries } = {},
) => {
  const range = parseCalendarLeaveRange({ from, to });
  const employees = await listCalendarEmployees(
    { viewerId },
    { session, maxEmployees },
  );
  if (!employees.length) return [];
  const identities = new Map(
    employees.map((employee) => [employee._id, employee]),
  );
  const requestsQuery = Leave.find({
    employeeId: { $in: employees.map((employee) => employee._id) },
    status: "approved",
    startDate: { $lte: range.to },
    endDate: { $gte: range.from },
  }).select("employeeId type startDate endDate days +calendarSnapshot");
  if (session) requestsQuery.session(session);
  if (maxRequests) requestsQuery.limit(maxRequests + 1);
  const requests = await requestsQuery.lean();
  if (maxRequests && requests.length > maxRequests) {
    throw new AppError(
      "Too many Calendar Leave requests; select a shorter period",
      413,
    );
  }
  const entries = [];
  const seen = new Set();
  for (const leave of requests) {
    const employee = identities.get(String(leave.employeeId));
    if (!employee)
      throw new AppError("Calendar employee scope needs reconciliation", 409);
    if (!["paid", "permission"].includes(leave.type)) {
      throw new AppError("Calendar Leave type needs reconciliation", 409);
    }
    for (const date of getLeaveDatesInRange({ leave, ...range })) {
      const key = `${date}:${employee._id}`;
      if (seen.has(key))
        throw new AppError(
          "Overlapping Approved Leave needs reconciliation",
          409,
        );
      seen.add(key);
      entries.push({ date, employee: { ...employee }, type: leave.type });
      if (maxEntries && entries.length > maxEntries) {
        throw new AppError(
          "Too many Calendar Leave dates; select a shorter period",
          413,
        );
      }
    }
  }
  return entries.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      a.employee._id.localeCompare(b.employee._id),
  );
};

const getPaidUsedDays = async (employeeId, session) => {
  const query = Leave.find({
    employeeId,
    type: "paid",
    status: "approved",
  }).select("days");
  if (session) query.session(session);
  const approvedLeaves = await query;
  return approvedLeaves.reduce((total, leave) => {
    if (
      !Number.isSafeInteger(leave.days) ||
      leave.days < 1 ||
      !Number.isSafeInteger(total + leave.days)
    ) {
      throw new AppError(
        "Approved paid-leave day counts need reconciliation",
        409,
      );
    }
    return total + leave.days;
  }, 0);
};

// Internal Dashboard source: monthly approvals, all-time Pending and current balance.
// The caller supplies its read-only snapshot and one captured office clock.
export const getLeaveDashboardSource = async ({ employeeId }, { now, session }) => {
  const employee = await authorizeLeaveHistory(employeeId, employeeId, { session, report: true });
  const asOfDate = getTodayIST(now);
  const from = `${asOfDate.slice(0, 7)}-01`;
  const end = new Date(`${from}T00:00:00.000Z`);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const to = end.toISOString().slice(0, 10);
  const approved = await Leave.find({ ...overlappingLeaveFilter(employeeId, { from, to }), status: 'approved' })
    .select('type status startDate endDate days +calendarSnapshot').limit(5001).session(session).lean();
  if (approved.length > 5000) throw new AppError('Too many monthly Leave requests; contact your administrator', 413);
  let paidApprovedDays = 0;
  for (const leave of approved) {
    getLeaveCalendar(leave);
    if (!['paid', 'permission'].includes(leave.type)) throw new AppError('Leave type needs reconciliation', 409);
    if (leave.type === 'paid') paidApprovedDays += countLeaveDaysInRange({ leave, from, to });
  }
  if (!Number.isSafeInteger(paidApprovedDays)) throw new AppError('Leave totals need reconciliation', 409);
  const pendingRequests = await Leave.countDocuments({ employeeId, status: 'pending' }).session(session);
  const recent = await Leave.find({ employeeId }).select('type status startDate endDate days createdAt')
    .sort({ createdAt: -1, _id: -1 }).limit(5).session(session).lean();
  const recentRequests = recent.map(leave => {
    validateLeaveReportRecord(leave);
    return { _id: String(leave._id), type: leave.type, status: leave.status, startDate: leave.startDate,
      endDate: leave.endDate, days: leave.days, createdAt: leave.createdAt.toISOString() };
  });
  let balance = { status: 'unavailable', reason: 'joining_date_missing', data: null };
  if (employee.joinDate) {
    if (!isDateOnly(employee.joinDate)) throw new AppError('Employee joining date needs reconciliation', 409);
    const paidUsedDays = await getPaidUsedDays(employeeId, session);
    balance = { status: 'available', reason: null,
      data: calculateLeaveBalance({ joinDate: employee.joinDate, paidUsedDays, asOfDate }) };
  }
  return { month: { from, to, approvedRequests: approved.length, paidApprovedDays }, pendingRequests, balance, recentRequests };
};

// Own Approved dates only: Dashboard must not fetch or expose a coworker roster.
export const listOwnApprovedLeaveDates = async ({ employeeId, from, to }, { session } = {}) => {
  const range = parseCalendarLeaveRange({ from, to });
  if ((Date.parse(to) - Date.parse(from)) / 86400000 >= 7) throw new AppError('Select one Dashboard week', 400);
  await authorizeLeaveHistory(employeeId, employeeId, { session });
  const rows = await Leave.find({ ...overlappingLeaveFilter(employeeId, range), status: 'approved' })
    .select('type startDate endDate days +calendarSnapshot').limit(5001).session(session).lean();
  if (rows.length > 5000) throw new AppError('Too many weekly Leave requests', 413);
  const entries = [], seen = new Set();
  for (const leave of rows) {
    if (!['paid', 'permission'].includes(leave.type)) throw new AppError('Leave type needs reconciliation', 409);
    for (const date of getLeaveDatesInRange({ leave, ...range })) {
      if (seen.has(date)) throw new AppError('Overlapping Approved Leave needs reconciliation', 409);
      seen.add(date);
      entries.push({ date, requestId: String(leave._id), type: leave.type });
    }
  }
  return entries.sort((a, b) => a.date.localeCompare(b.date));
};

// One authorized snapshot supplies reporting rows and today's unfiltered balance.
// Public Leave reads keep their existing contracts; Reports never receives calendars.
export const getLeaveReportSource = async (
  { actorId, employeeId, filters },
  { now = new Date() } = {},
) => {
  const scope = parseLeaveReportScope(filters);
  const asOfDate = getTodayIST(now);
  return mongoose.connection.transaction(
    async (session) => {
      const target = await authorizeLeaveHistory(actorId, employeeId, {
        session,
        report: true,
      });
      if (!["active", "disabled"].includes(target.status)) {
        throw new AppError("Employee report access is not allowed", 403);
      }
      if (typeof target.fullName !== "string" || !target.fullName.trim()) {
        throw new AppError(
          "Employee report identity needs reconciliation",
          409,
        );
      }
      const requests = await Leave.find({
        ...overlappingLeaveFilter(employeeId, scope),
        ...(scope.type ? { type: scope.type } : {}),
        ...(scope.status ? { status: scope.status } : {}),
      })
        .sort({ createdAt: -1, _id: -1 })
        .limit(LEAVE_REPORT_MAX_ROWS + 1)
        .select(
          "type status startDate endDate days createdAt +calendarSnapshot",
        )
        .session(session)
        .lean();
      if (requests.length > LEAVE_REPORT_MAX_ROWS) {
        throw new AppError(
          "Report has too many requests; choose a narrower period or filters",
          413,
        );
      }
      const rows = requests.map((leave) => {
        validateLeaveReportRecord(leave);
        getLeaveCalendar(leave); // Saved counts must be internally consistent in any state.
        return {
          _id: String(leave._id),
          type: leave.type,
          status: leave.status,
          startDate: leave.startDate,
          endDate: leave.endDate,
          requestWorkingDays: leave.days,
          approvedWorkingDaysInPeriod:
            leave.status === "approved"
              ? countLeaveDaysInRange({ leave, ...scope })
              : 0,
          appliedAt: leave.createdAt.toISOString(),
        };
      });
      let currentBalance;
      if (target.status === "disabled" || !target.joinDate) {
        currentBalance = {
          status: "unavailable",
          asOfDate,
          data: null,
          reason:
            target.status === "disabled"
              ? "employee_disabled"
              : "joining_date_missing",
        };
      } else {
        if (!isDateOnly(target.joinDate))
          throw new AppError("Employee joining date needs reconciliation", 409);
        const paidUsedDays = await getPaidUsedDays(employeeId, session);
        currentBalance = {
          status: "available",
          asOfDate,
          reason: null,
          data: calculateLeaveBalance({
            joinDate: target.joinDate,
            paidUsedDays,
            asOfDate,
          }),
        };
      }
      return {
        employee: {
          _id: new mongoose.Types.ObjectId(employeeId).toHexString(),
          fullName: target.fullName,
        },
        rows,
        currentBalance,
      };
    },
    { readConcern: { level: "snapshot" }, readPreference: "primary" },
  );
};

export const getLeaveBalance = async ({ employeeId }) => {
  if (!mongoose.isObjectIdOrHexString(employeeId)) {
    throw new AppError("Invalid employee ID", 400);
  }

  const employee = await Employee.findById(employeeId).select(
    "joinDate role status",
  );
  if (!employee) throw new AppError("Employee not found", 404);
  if (employee.status !== "active" || employee.role !== "employee") {
    throw new AppError("Employee leave access is not allowed", 403);
  }
  if (!employee.joinDate) {
    throw new AppError("Employee joining date is not set yet", 409);
  }

  // Include approved future leave: its balance is deducted on approval.
  // Historical approved paid requests must be imported before operational use.
  const paidUsedDays = await getPaidUsedDays(employeeId);
  return calculateLeaveBalance({ joinDate: employee.joinDate, paidUsedDays });
};

export const createLeaveRequest = async ({ employeeId, input }) => {
  if (!mongoose.isObjectIdOrHexString(employeeId)) {
    throw new AppError("Invalid employee ID", 400);
  }
  const data = parseLeaveRequest(input);

  // These models must be registered by their owning modules before integration.
  const Department = mongoose.models.Department;
  const Holiday = mongoose.models.Holiday;
  if (!Department || !Holiday) {
    throw new AppError(
      "Department and holiday calendar setup is not ready",
      503,
    );
  }

  return mongoose.connection.transaction(async (session) => {
    // A real write makes competing submissions for this employee conflict/retry.
    // All future leave mutations must use the same employee transaction guard.
    const employee = await Employee.findOneAndUpdate(
      { _id: employeeId },
      { $inc: { __v: 1 } },
      { returnDocument: "after", session },
    ).select("department joinDate role status");

    if (!employee) throw new AppError("Employee not found", 404);
    if (employee.status !== "active" || employee.role !== "employee") {
      throw new AppError("Employee leave access is not allowed", 403);
    }

    const department = await Department.findById(employee.department)
      .select("workingDays")
      .session(session);
    if (!department)
      throw new AppError("Employee department is not configured", 409);

    const holidays = await Holiday.find({
      officeClosed: true,
      date: { $gte: data.startDate, $lte: data.endDate },
    })
      .select("date")
      .session(session);

    const calendarSnapshot = createCalendarSnapshot({
      departmentId: employee.department,
      startDate: data.startDate,
      endDate: data.endDate,
      workingDays: department.workingDays,
      officeClosedDates: holidays.map((holiday) => holiday.date),
    });
    const days = countWorkingDays({
      startDate: data.startDate,
      endDate: data.endDate,
      ...calendarSnapshot,
    });
    if (days === 0)
      throw new AppError("Request must include a working day", 400);

    const overlap = await Leave.exists({
      employeeId,
      status: { $in: ["pending", "approved"] },
      startDate: { $lte: data.endDate },
      endDate: { $gte: data.startDate },
    }).session(session);
    if (overlap)
      throw new AppError("Leave dates overlap an existing request", 409);

    if (data.type === "paid") {
      const paidUsedDays = await getPaidUsedDays(employeeId, session);
      const balance = calculateLeaveBalance({
        joinDate: employee.joinDate,
        paidUsedDays,
      });
      if (days > balance.paidAvailableDays) {
        throw new AppError("Insufficient paid-leave balance", 409);
      }
    }

    // Never accept employee identity, counted days, or status from the client.
    const [leave] = await Leave.create(
      [
        {
          employeeId,
          type: data.type,
          startDate: data.startDate,
          endDate: data.endDate,
          reason: data.reason,
          days,
          calendarSnapshot,
          status: "pending",
        },
      ],
      { session },
    );
    // Return only API fields, excluding Mongoose's internal version metadata.
    return {
      _id: leave._id,
      employeeId: leave.employeeId,
      type: leave.type,
      startDate: leave.startDate,
      endDate: leave.endDate,
      reason: leave.reason,
      attachment: null,
      days: leave.days,
      status: leave.status,
      decidedBy: leave.decidedBy,
      decidedAt: leave.decidedAt,
      remark: leave.remark,
      createdAt: leave.createdAt,
      updatedAt: leave.updatedAt,
    };
  });
};

export const getMyLeaveRequests = async ({ employeeId, query = {} }) => {
  if (!mongoose.isObjectIdOrHexString(employeeId)) {
    throw new AppError("Invalid employee ID", 400);
  }
  const filters = parseLeaveListQuery(query);
  const employee = await Employee.findById(employeeId).select("role status");
  if (!employee) throw new AppError("Employee not found", 404);
  if (employee.status !== "active" || employee.role !== "employee") {
    throw new AppError("Employee leave access is not allowed", 403);
  }

  return listLeaveRequests(filters, employeeId);
};

export const getAdminLeaveRequests = async ({ actorId, query = {} }) => {
  if (!mongoose.isObjectIdOrHexString(actorId)) {
    throw new AppError("Invalid account ID", 400);
  }
  const actor = await Employee.findById(actorId).select("role status");
  if (!actor) throw new AppError("Account not found", 404);
  // Recheck the stored account: a stale role in the auth context grants no access.
  if (actor.status !== "active" || actor.role !== "admin") {
    throw new AppError("Admin leave access is not allowed", 403);
  }
  const filters = parseAdminLeaveListQuery(query);
  return listLeaveRequests(filters, filters.employeeId, true);
};

// Both lists use identical filtering/count rules; only Admin receives identity.
const listLeaveRequests = async (
  filters,
  employeeId,
  includeEmployee = false,
  sharedHistory = false,
) => {
  // Aggregation does not cast IDs automatically, unlike normal Mongoose queries.
  const match = employeeId
    ? { employeeId: new mongoose.Types.ObjectId(employeeId) }
    : {};
  if (filters.type) match.type = filters.type;
  if (sharedHistory) {
    Object.assign(match, overlappingLeaveFilter(employeeId, filters));
  } else if (filters.from || filters.to) {
    match.startDate = {};
    if (filters.from) match.startDate.$gte = filters.from;
    if (filters.to) match.startDate.$lte = filters.to;
  }
  if (filters.search) {
    // Escape special characters: search text is not a user-supplied regex.
    const escaped = filters.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const labels = {
      paid: "paid leave",
      permission: "permission leave unpaid",
    };
    const types = Object.keys(labels).filter((type) =>
      labels[type].includes(filters.search.toLowerCase()),
    );
    match.$or = [{ reason: { $regex: escaped, $options: "i" } }];
    if (types.length) match.$or.push({ type: { $in: types } });
  }

  const sort =
    filters.sortBy === "status"
      ? { status: 1, createdAt: -1, _id: -1 }
      : { createdAt: -1, _id: -1 };

  // One query returns the page and counts from the same filtered input.
  // Status tabs retain their counts even when one status is selected.
  const [result] = await Leave.aggregate([
    { $match: match },
    { $sort: sort },
    {
      $facet: {
        items: [
          ...(filters.status ? [{ $match: { status: filters.status } }] : []),
          { $skip: (filters.page - 1) * filters.limit },
          { $limit: filters.limit },
          ...(includeEmployee
            ? [
                {
                  $lookup: {
                    from: Employee.collection.name,
                    localField: "employeeId",
                    foreignField: "_id",
                    pipeline: [{ $project: { fullName: 1, email: 1 } }],
                    as: "employee",
                  },
                },
              ]
            : []),
          {
            $project: {
              _id: 1,
              type: 1,
              startDate: 1,
              endDate: 1,
              days: 1,
              ...(!sharedHistory
                ? {
                    reason: 1,
                    attachment: {
                      $cond: [
                        { $ifNull: ["$attachment", false] },
                        {
                          mimeType: "$attachment.mimeType",
                          sizeBytes: "$attachment.sizeBytes",
                          uploadedAt: "$attachment.uploadedAt",
                        },
                        null,
                      ],
                    },
                  }
                : {}),
              status: 1,
              createdAt: 1,
              ...(includeEmployee
                ? {
                    employeeId: 1,
                    employee: {
                      $ifNull: [{ $arrayElemAt: ["$employee", 0] }, null],
                    },
                  }
                : {}),
            },
          },
        ],
        statusCounts: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
      },
    },
  ]);

  const counts = {
    total: 0,
    pending: 0,
    approved: 0,
    rejected: 0,
    cancelled: 0,
  };
  for (const group of result?.statusCounts ?? []) {
    counts.total += group.count;
    if (["pending", "approved", "rejected", "cancelled"].includes(group._id)) {
      counts[group._id] = group.count;
    }
  }
  const total = filters.status ? counts[filters.status] : counts.total;
  return {
    items: (result?.items ?? []).map((item) =>
      sharedHistory
        ? {
            _id: item._id,
            type: item.type,
            startDate: item.startDate,
            endDate: item.endDate,
            days: item.days,
            status: item.status,
            createdAt: item.createdAt,
          }
        : {
            ...item,
            attachment: serializeLeaveAttachment(item.attachment, item._id),
          },
    ),
    counts,
    pagination: {
      page: filters.page,
      limit: filters.limit,
      total,
      totalPages: Math.ceil(total / filters.limit),
    },
  };
};

export const getLeaveRequest = async ({ actorId, requestId }) => {
  if (!mongoose.isObjectIdOrHexString(actorId)) {
    throw new AppError("Invalid account ID", 400);
  }
  if (!mongoose.isObjectIdOrHexString(requestId)) {
    throw new AppError("Invalid leave request ID", 400);
  }

  const actor = await Employee.findById(actorId).select("role status");
  if (!actor) throw new AppError("Account not found", 404);
  if (
    actor.status !== "active" ||
    !["employee", "admin"].includes(actor.role)
  ) {
    throw new AppError("Leave access is not allowed", 403);
  }

  const isAdmin = actor.role === "admin";
  // Only a verified Admin may omit the owner condition.
  const filter = {
    _id: requestId,
    ...(!isAdmin ? { employeeId: actorId } : {}),
  };
  const fields =
    "type startDate endDate days reason status decidedAt remark createdAt updatedAt +attachment";
  const leave = await Leave.findOne(filter)
    .select(isAdmin ? `${fields} employeeId decidedBy` : fields)
    .lean();
  if (!leave) throw new AppError("Leave request not found", 404);

  // Explicit fields keep future internal metadata out of employee responses.
  const result = {
    _id: leave._id,
    type: leave.type,
    startDate: leave.startDate,
    endDate: leave.endDate,
    days: leave.days,
    reason: leave.reason,
    attachment: serializeLeaveAttachment(leave.attachment, leave._id),
    status: leave.status,
    decidedAt: leave.decidedAt ?? null,
    remark: leave.remark || null,
    createdAt: leave.createdAt,
    updatedAt: leave.updatedAt,
  };
  if (isAdmin) {
    const employee = await Employee.findById(leave.employeeId)
      .select("fullName email")
      .lean();
    result.employeeId = leave.employeeId;
    result.employee = employee
      ? {
          _id: employee._id,
          fullName: employee.fullName,
          email: employee.email,
        }
      : null;
    result.decidedBy = leave.decidedBy ?? null;
  }
  return result;
};

export const cancelMyLeaveRequest = async ({ employeeId, requestId }) => {
  if (
    !mongoose.isObjectIdOrHexString(employeeId) ||
    !mongoose.isObjectIdOrHexString(requestId)
  ) {
    throw new AppError("Invalid employee or leave request ID", 400);
  }

  return mongoose.connection.transaction(async (session) => {
    // Same per-employee guard as submission and Admin decisions.
    const employee = await Employee.findOneAndUpdate(
      { _id: employeeId },
      { $inc: { __v: 1 } },
      { returnDocument: "after", session },
    ).select("role status");
    if (!employee) throw new AppError("Employee not found", 404);
    if (employee.status !== "active" || employee.role !== "employee") {
      throw new AppError("Employee leave access is not allowed", 403);
    }

    // The condition prevents cancelling Approved requests, even during a race.
    const leave = await Leave.findOneAndUpdate(
      { _id: requestId, employeeId, status: "pending" },
      { $set: { status: "cancelled" } },
      { returnDocument: "after", runValidators: true, session },
    )
      .select("status updatedAt")
      .lean();

    if (!leave) {
      const exists = await Leave.exists({ _id: requestId, employeeId }).session(
        session,
      );
      if (!exists) throw new AppError("Leave request not found", 404);
      throw new AppError("Only Pending leave requests can be cancelled", 409);
    }

    // Pending did not deduct balance, so there is nothing to restore.
    return { _id: leave._id, status: leave.status, updatedAt: leave.updatedAt };
  });
};

export const decideLeaveRequest = async ({ actorId, requestId, input }) => {
  if (
    !mongoose.isObjectIdOrHexString(actorId) ||
    !mongoose.isObjectIdOrHexString(requestId)
  ) {
    throw new AppError("Invalid account or leave request ID", 400);
  }
  const { decision, remark } = parseLeaveDecision(input);

  return mongoose.connection.transaction(async (session) => {
    const actor = await Employee.findById(actorId)
      .select("role status")
      .session(session);
    if (!actor) throw new AppError("Account not found", 404);
    if (actor.role !== "admin" || actor.status !== "active") {
      throw new AppError("Admin leave access is not allowed", 403);
    }

    const leave = await Leave.findById(requestId)
      .select("employeeId type status startDate endDate days +calendarSnapshot")
      .session(session);
    if (!leave) throw new AppError("Leave request not found", 404);
    if (leave.status !== "pending") {
      throw new AppError("Only Pending leave requests can be decided", 409);
    }

    // Lock the TARGET employee, so approvals, submission, and cancellation conflict/retry.
    const employee = await Employee.findOneAndUpdate(
      { _id: leave.employeeId },
      { $inc: { __v: 1 } },
      { returnDocument: "after", session },
    ).select("role status joinDate department email fullName");
    if (
      !employee ||
      employee.role !== "employee" ||
      employee.status !== "active"
    ) {
      throw new AppError(
        "Leave decisions require an active employee account",
        409,
      );
    }

    if (decision === "approved") {
      if (
        !["paid", "permission"].includes(leave.type) ||
        !Number.isSafeInteger(leave.days) ||
        leave.days < 1 ||
        !isDateOnly(leave.startDate) ||
        !isDateOnly(leave.endDate) ||
        leave.endDate < leave.startDate
      ) {
        throw new AppError(
          "Leave dates, type, or day count need reconciliation",
          409,
        );
      }
      // Do not apply future-only submission rules: old Pending requests may be reviewed.
      if (leave.calendarSnapshot != null) {
        const currentCalendar = await loadLeaveCalendar(
          employee.department,
          leave,
          session,
        );
        assertUnchangedLeaveDates(leave, currentCalendar);
      }
      const overlap = await Leave.exists({
        _id: { $ne: requestId },
        employeeId: leave.employeeId,
        status: "approved",
        startDate: { $lte: leave.endDate },
        endDate: { $gte: leave.startDate },
      }).session(session);
      if (overlap)
        throw new AppError("Leave dates overlap an approved request", 409);

      if (leave.type === "paid") {
        const paidUsedDays = await getPaidUsedDays(leave.employeeId, session);
        const balance = calculateLeaveBalance({
          joinDate: employee.joinDate,
          paidUsedDays,
        });
        if (leave.days > balance.paidAvailableDays) {
          throw new AppError("Insufficient paid-leave balance", 409);
        }
      }
    }

    // One conditional write records the decision. Balance reads count Approved records,
    // so no second balance counter/deduction is needed.
    const decidedAt = new Date();
    const updated = await Leave.findOneAndUpdate(
      { _id: requestId, employeeId: leave.employeeId, status: "pending" },
      {
        $set: {
          status: decision,
          decidedBy: actorId,
          decidedAt,
          remark,
          decisionEmail: {
            status: "queued",
            to: employee.email ?? null,
            fullName: employee.fullName ?? null,
            attempts: 0,
            nextAttemptAt: decidedAt,
          },
        },
      },
      { returnDocument: "after", runValidators: true, session },
    )
      .select("status decidedBy decidedAt remark updatedAt")
      .lean();
    if (!updated)
      throw new AppError("Only Pending leave requests can be decided", 409);
    return {
      _id: updated._id,
      status: updated.status,
      decidedBy: updated.decidedBy,
      decidedAt: updated.decidedAt,
      remark: updated.remark ?? null,
      updatedAt: updated.updatedAt,
    };
  });
};

export const getMyMonthlyUsage = async ({ employeeId, query = {} }) => {
  if (!mongoose.isObjectIdOrHexString(employeeId)) {
    throw new AppError("Invalid employee ID", 400);
  }
  const year = parseLeaveUsageQuery(query);
  const yearText = String(year).padStart(4, "0");
  const employee = await Employee.findById(employeeId).select(
    "role status department",
  );
  if (!employee) throw new AppError("Employee not found", 404);
  if (employee.status !== "active" || employee.role !== "employee") {
    throw new AppError("Employee leave access is not allowed", 403);
  }

  const requests = await Leave.find({
    employeeId,
    type: "paid",
    status: "approved",
    startDate: { $lte: `${yearText}-12-31` },
    endDate: { $gte: `${yearText}-01-01` },
  }).select("startDate endDate days +calendarSnapshot");

  const crossMonth = requests.filter(
    (leave) =>
      leave.calendarSnapshot == null &&
      leave.startDate?.slice(0, 7) !== leave.endDate?.slice(0, 7),
  );
  let workingDays;
  let officeClosedDates = [];
  if (crossMonth.length) {
    const Department = mongoose.models.Department;
    const Holiday = mongoose.models.Holiday;
    if (!Department || !Holiday) {
      throw new AppError(
        "Calendar setup is required to split cross-month usage",
        503,
      );
    }
    const department = await Department.findById(employee.department).select(
      "workingDays",
    );
    if (!department)
      throw new AppError("Employee department is not configured", 409);
    workingDays = department.workingDays;

    const from = crossMonth.map((leave) => leave.startDate).sort()[0];
    const to = crossMonth
      .map((leave) => leave.endDate)
      .sort()
      .at(-1);
    const holidays = await Holiday.find({
      officeClosed: true,
      date: { $gte: from, $lte: to },
    }).select("date");
    officeClosedDates = holidays.map((holiday) => holiday.date);
  }

  // Cross-month history needs a calendar consistent with its approved day count.
  return calculateMonthlyUsage({
    year,
    requests,
    workingDays,
    officeClosedDates,
  });
};
