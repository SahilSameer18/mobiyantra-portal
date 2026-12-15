import mongoose from "mongoose";
import { AppError } from "../../utils/AppError.js";
import { getTodayIST, isDateOnly } from "../../utils/dates.js";
import { isWorkingDay } from "../../utils/workingDays.js";
import { Employee } from "../employees/employee.model.js";
import { Department } from "../organizations/organizations.model.js";
import { getTodayAttendance } from "../attendance/attendance.service.js";
import {
  getLeaveDashboardSource,
  listOwnApprovedLeaveDates,
} from "../leave/leave.service.js";
import { listHolidays } from "../holidays/holiday.service.js";
import {
  addDashboardDays,
  parseDashboardQuery,
} from "./dashboard.validation.js";

const unavailable = (reason) => ({ status: "unavailable", reason, data: null });
const available = (data) => ({ status: "available", reason: null, data });

async function employeeContext(employeeId, session) {
  if (!mongoose.isObjectIdOrHexString(employeeId))
    throw new AppError("Invalid account ID", 400);
  const employee = await Employee.findById(employeeId)
    .select("fullName role status joinDate department")
    .session(session)
    .lean();
  if (!employee) throw new AppError("Account not found", 404);
  if (employee.status !== "active" || employee.role !== "employee")
    throw new AppError("Employee Dashboard access required", 403);
  if (typeof employee.fullName !== "string" || !employee.fullName.trim())
    throw new AppError("Employee name needs reconciliation", 409);
  if (employee.joinDate && !isDateOnly(employee.joinDate))
    throw new AppError("Employee joining date needs reconciliation", 409);
  return employee;
}

async function plannedWeek(employee, range, today, session) {
  if (!employee.joinDate) return unavailable("joining_date_missing");
  if (!employee.department) return unavailable("department_missing");
  // Read-only adapter until the Employee owner supplies the shared context export.
  const department = await Department.findById(employee.department)
    .select("workingDays")
    .session(session)
    .lean();
  if (!department) return unavailable("department_missing");
  if (
    !Array.isArray(department.workingDays) ||
    !department.workingDays.length ||
    new Set(department.workingDays).size !== department.workingDays.length
  ) {
    throw new AppError("Department schedule needs reconciliation", 409);
  }
  const holidays = await listHolidays(
    { from: range.from, to: range.to },
    { session, maxRows: 1000 },
  );
  const leaves = await listOwnApprovedLeaveDates(
    { employeeId: String(employee._id), from: range.from, to: range.to },
    { session },
  );
  const byDate = new Map(
    leaves.map((entry) => [
      entry.date,
      { requestId: entry.requestId, type: entry.type },
    ]),
  );
  const days = Array.from({ length: 7 }, (_, index) => {
    const date = addDashboardDays(range.from, index);
    const occasions = holidays.filter((holiday) => holiday.date === date);
    const officeClosed = occasions.some((holiday) => holiday.officeClosed);
    const working = isWorkingDay({ date, workingDays: department.workingDays });
    return {
      date,
      isToday: date === today,
      plannedStatus:
        date < employee.joinDate
          ? "before_joining"
          : officeClosed
            ? "office_closed"
            : working
              ? "office"
              : "week_off",
      holidays: occasions.map(({ _id, name, category, officeClosed }) => ({
        _id: String(_id),
        name,
        category,
        officeClosed,
      })),
      leave: byDate.get(date) ?? null,
    };
  });
  return available({ ...range, scheduleBasis: "current_department", days });
}

const bounded = (data) => {
  if (Buffer.byteLength(JSON.stringify(data)) > 2 * 1024 * 1024)
    throw new AppError("Dashboard result is too large", 413);
  return data;
};

export const getDashboard = async (
  { employeeId, query = {} },
  { now = new Date(), weekOnly = false } = {},
) => {
  const range = parseDashboardQuery(query, { week: weekOnly, now });
  const asOfDate = getTodayIST(now);
  const data = await mongoose.connection.transaction(
    async (session) => {
      const employee = await employeeContext(employeeId, session);
      const context = {
        generatedAt: now.toISOString(),
        asOfDate,
        timezone: "Asia/Kolkata",
      };
      const week = await plannedWeek(employee, range, asOfDate, session);
      if (weekOnly) return { ...context, week };
      const leave = await getLeaveDashboardSource(
        { employeeId },
        { now, session },
      );
      return {
        ...context,
        employee: { _id: String(employee._id), fullName: employee.fullName },
        internship: unavailable("internship_not_verified"),
        leave,
        week,
      };
    },
    { readConcern: { level: "snapshot" }, readPreference: "primary" },
  );
  if (!weekOnly) {
    // Attendance currently owns its clock and has no snapshot option. Keep its real
    // read separate; never describe it as part of the snapshot above.
    const attendance = await getTodayAttendance({ employeeId });
    if (attendance.date !== asOfDate)
      throw new AppError("Office date changed; refresh the Dashboard", 409);
    if (attendance.punchOutAt && attendance.punchOutAt < attendance.punchInAt) {
      throw new AppError("Attendance times need reconciliation", 409);
    }
    data.attendance = {
      date: attendance.date,
      status: attendance.status,
      punchInAt: attendance.punchInAt,
      punchOutAt: attendance.punchOutAt,
      workedMinutes: attendance.workedMinutes,
      ...(attendance.dayType ? { dayType: attendance.dayType } : {}),
    };
  }
  return bounded(data);
};
