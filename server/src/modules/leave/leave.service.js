import mongoose from "mongoose";
import { Employee } from "../employees/employee.model.js";
import { Leave } from "./leave.model.js";
import { calculateLeaveBalance } from "./leave.calculations.js";
import { AppError } from "../../utils/AppError.js";
import { countWorkingDays } from "../../utils/workingDays.js";
import { parseLeaveRequest } from "./leave.validation.js";

const getPaidUsedDays = async (employeeId, session) => {
  const query = Leave.find({ employeeId, type: "paid", status: "approved" }).select("days");
  if (session) query.session(session);
  const approvedLeaves = await query;
  return approvedLeaves.reduce((total, leave) => total + leave.days, 0);
};

export const getLeaveBalance = async ({ employeeId }) => {
  if (!mongoose.isObjectIdOrHexString(employeeId)) {
    throw new AppError("Invalid employee ID", 400);
  }

  const employee = await Employee.findById(employeeId).select("joinDate role status");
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
    throw new AppError("Department and holiday calendar setup is not ready", 503);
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
      .select("workingDays").session(session);
    if (!department) throw new AppError("Employee department is not configured", 409);

    const holidays = await Holiday.find({
      officeClosed: true,
      date: { $gte: data.startDate, $lte: data.endDate },
    }).select("date").session(session);

    const days = countWorkingDays({
      startDate: data.startDate,
      endDate: data.endDate,
      workingDays: department.workingDays,
      officeClosedDates: holidays.map((holiday) => holiday.date),
    });
    if (days === 0) throw new AppError("Request must include a working day", 400);

    const overlap = await Leave.exists({
      employeeId,
      status: { $in: ["pending", "approved"] },
      startDate: { $lte: data.endDate },
      endDate: { $gte: data.startDate },
    }).session(session);
    if (overlap) throw new AppError("Leave dates overlap an existing request", 409);

    if (data.type === "paid") {
      const paidUsedDays = await getPaidUsedDays(employeeId, session);
      const balance = calculateLeaveBalance({ joinDate: employee.joinDate, paidUsedDays });
      if (days > balance.paidAvailableDays) {
        throw new AppError("Insufficient paid-leave balance", 409);
      }
    }

    // Never accept employee identity, counted days, or status from the client.
    const [leave] = await Leave.create([{
      employeeId,
      type: data.type,
      startDate: data.startDate,
      endDate: data.endDate,
      reason: data.reason,
      days,
      status: "pending",
    }], { session });
    return leave;
  });
};
