import mongoose from "mongoose";
import { Employee } from "../employees/employee.model.js";
import { Leave } from "./leave.model.js";
import { calculateLeaveBalance, calculateMonthlyUsage } from "./leave.calculations.js";
import { AppError } from "../../utils/AppError.js";
import { countWorkingDays } from "../../utils/workingDays.js";
import { parseLeaveListQuery, parseLeaveRequest, parseLeaveUsageQuery } from "./leave.validation.js";

const getPaidUsedDays = async (employeeId, session) => {
  const query = Leave.find({
    employeeId,
    type: "paid",
    status: "approved",
  }).select("days");
  if (session) query.session(session);
  const approvedLeaves = await query;
  return approvedLeaves.reduce((total, leave) => total + leave.days, 0);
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
      { new: true, session },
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

    const days = countWorkingDays({
      startDate: data.startDate,
      endDate: data.endDate,
      workingDays: department.workingDays,
      officeClosedDates: holidays.map((holiday) => holiday.date),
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
          status: "pending",
        },
      ],
      { session },
    );
    return leave;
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

  // Aggregation does not cast IDs automatically, unlike normal Mongoose queries.
  const match = { employeeId: new mongoose.Types.ObjectId(employeeId) };
  if (filters.type) match.type = filters.type;
  if (filters.from || filters.to) {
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
          {
            $project: {
              _id: 1,
              type: 1,
              startDate: 1,
              endDate: 1,
              days: 1,
              reason: 1,
              status: 1,
              createdAt: 1,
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
    items: result?.items ?? [],
    counts,
    pagination: {
      page: filters.page,
      limit: filters.limit,
      total,
      totalPages: Math.ceil(total / filters.limit),
    },
  };
};

export const getMyLeaveRequest = async ({ employeeId, requestId }) => {
  if (!mongoose.isObjectIdOrHexString(employeeId)) {
    throw new AppError("Invalid employee ID", 400);
  }
  if (!mongoose.isObjectIdOrHexString(requestId)) {
    throw new AppError("Invalid leave request ID", 400);
  }

  const employee = await Employee.findById(employeeId).select("role status");
  if (!employee) throw new AppError("Employee not found", 404);
  if (employee.status !== "active" || employee.role !== "employee") {
    throw new AppError("Employee leave access is not allowed", 403);
  }

  // Scope the database query to the owner, not just the supplied request ID.
  const leave = await Leave.findOne({ _id: requestId, employeeId })
    .select("type startDate endDate days reason status decidedAt remark createdAt updatedAt")
    .lean();
  if (!leave) throw new AppError("Leave request not found", 404);

  // Explicit fields keep future internal metadata out of employee responses.
  return {
    _id: leave._id,
    type: leave.type,
    startDate: leave.startDate,
    endDate: leave.endDate,
    days: leave.days,
    reason: leave.reason,
    status: leave.status,
    decidedAt: leave.decidedAt ?? null,
    remark: leave.remark || null,
    createdAt: leave.createdAt,
    updatedAt: leave.updatedAt,
  };
};

export const cancelMyLeaveRequest = async ({ employeeId, requestId }) => {
  if (!mongoose.isObjectIdOrHexString(employeeId) || !mongoose.isObjectIdOrHexString(requestId)) {
    throw new AppError("Invalid employee or leave request ID", 400);
  }

  return mongoose.connection.transaction(async (session) => {
    // Same per-employee guard as submission; future Admin decisions must share it.
    const employee = await Employee.findOneAndUpdate(
      { _id: employeeId }, { $inc: { __v: 1 } }, { new: true, session },
    ).select("role status");
    if (!employee) throw new AppError("Employee not found", 404);
    if (employee.status !== "active" || employee.role !== "employee") {
      throw new AppError("Employee leave access is not allowed", 403);
    }

    // The condition prevents cancelling Approved requests, even during a race.
    const leave = await Leave.findOneAndUpdate(
      { _id: requestId, employeeId, status: "pending" },
      { $set: { status: "cancelled" } },
      { new: true, runValidators: true, session },
    ).select("status updatedAt").lean();

    if (!leave) {
      const exists = await Leave.exists({ _id: requestId, employeeId }).session(session);
      if (!exists) throw new AppError("Leave request not found", 404);
      throw new AppError("Only Pending leave requests can be cancelled", 409);
    }

    // Pending did not deduct balance, so there is nothing to restore.
    return { _id: leave._id, status: leave.status, updatedAt: leave.updatedAt };
  });
};

export const getMyMonthlyUsage = async ({ employeeId, query = {} }) => {
  if (!mongoose.isObjectIdOrHexString(employeeId)) {
    throw new AppError("Invalid employee ID", 400);
  }
  const year = parseLeaveUsageQuery(query);
  const yearText = String(year).padStart(4, "0");
  const employee = await Employee.findById(employeeId).select("role status department");
  if (!employee) throw new AppError("Employee not found", 404);
  if (employee.status !== "active" || employee.role !== "employee") {
    throw new AppError("Employee leave access is not allowed", 403);
  }

  const requests = await Leave.find({
    employeeId, type: "paid", status: "approved",
    startDate: { $lte: `${yearText}-12-31` },
    endDate: { $gte: `${yearText}-01-01` },
  }).select("startDate endDate days");

  const crossMonth = requests.filter((leave) => leave.startDate?.slice(0, 7) !== leave.endDate?.slice(0, 7));
  let workingDays;
  let officeClosedDates = [];
  if (crossMonth.length) {
    const Department = mongoose.models.Department;
    const Holiday = mongoose.models.Holiday;
    if (!Department || !Holiday) {
      throw new AppError("Calendar setup is required to split cross-month usage", 503);
    }
    const department = await Department.findById(employee.department).select("workingDays");
    if (!department) throw new AppError("Employee department is not configured", 409);
    workingDays = department.workingDays;

    const from = crossMonth.map((leave) => leave.startDate).sort()[0];
    const to = crossMonth.map((leave) => leave.endDate).sort().at(-1);
    const holidays = await Holiday.find({ officeClosed: true, date: { $gte: from, $lte: to } }).select("date");
    officeClosedDates = holidays.map((holiday) => holiday.date);
  }

  // Cross-month history needs a calendar consistent with its approved day count.
  return calculateMonthlyUsage({ year, requests, workingDays, officeClosedDates });
};
