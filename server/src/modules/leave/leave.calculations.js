import { AppError } from "../../utils/AppError.js";
import { getTodayIST, isDateOnly } from "../../utils/dates.js";
import { countWorkingDays, isWorkingDay } from "../../utils/workingDays.js";
import { parseCalendarSnapshot, parseCalendarLeaveRange } from "./leave.validation.js";

export const createCalendarSnapshot = ({ departmentId, workingDays, officeClosedDates, startDate, endDate }) => {
  // Validate the source before normalizing it; malformed data must not become zero usage.
  countWorkingDays({ startDate, endDate, workingDays, officeClosedDates });
  return parseCalendarSnapshot({
    version: 1, departmentId: String(departmentId),
    workingDays: [...new Set(workingDays)].sort((a, b) => a - b),
    officeClosedDates: [...new Set(officeClosedDates)]
      .filter(date => date >= startDate && date <= endDate).sort(),
    capturedAt: new Date(),
  }, { startDate, endDate });
};

export const getLeaveCalendar = (leave) => {
  if (!isDateOnly(leave.startDate) || !isDateOnly(leave.endDate)
      || leave.startDate > leave.endDate || !Number.isSafeInteger(leave.days) || leave.days < 1) {
    throw new AppError("Leave dates/day count need reconciliation", 409);
  }
  if (leave.calendarSnapshot == null) return null;
  const calendar = parseCalendarSnapshot(leave.calendarSnapshot, leave);
  if (countWorkingDays({ startDate: leave.startDate, endDate: leave.endDate, ...calendar }) !== leave.days) {
    throw new AppError("Leave calendar/day count needs reconciliation", 409);
  }
  return calendar;
};

export const countLeaveDaysInRange = ({ leave, from, to }) => {
  const calendar = getLeaveCalendar(leave);
  const startDate = leave.startDate > from ? leave.startDate : from;
  const endDate = leave.endDate < to ? leave.endDate : to;
  if (startDate > endDate) return 0;
  if (from <= leave.startDate && to >= leave.endDate) return leave.days;
  if (!calendar) {
    throw new AppError("Historical Leave calendar is missing; reconcile partial-range usage", 409);
  }
  return countWorkingDays({ startDate, endDate, ...calendar });
};

export const getLeaveDatesInRange = ({ leave, from, to }) => {
  parseCalendarLeaveRange({ from, to });
  const calendar = getLeaveCalendar(leave);
  if (leave.endDate < from || leave.startDate > to) return [];
  if (!calendar) {
    // A valid one-day total proves its date without inventing an old weekly schedule.
    if (leave.startDate === leave.endDate && leave.days === 1) return [leave.startDate];
    throw new AppError("Historical Leave calendar is missing; reconcile Calendar dates", 409);
  }
  const first = Date.parse(`${leave.startDate > from ? leave.startDate : from}T00:00:00.000Z`);
  const last = Date.parse(`${leave.endDate < to ? leave.endDate : to}T00:00:00.000Z`);
  const dates = [];
  for (let instant = first; instant <= last; instant += 86400000) {
    const date = new Date(instant).toISOString().slice(0, 10);
    if (isWorkingDay({ date, ...calendar })) dates.push(date);
  }
  return dates;
};

export const assertUnchangedLeaveDates = (leave, currentCalendar) => {
  const saved = getLeaveCalendar(leave);
  if (!saved) return; // Legacy Pending requests retain their existing approval rules.
  const { startDate, endDate } = leave;
  const closures = [...new Set([...saved.officeClosedDates, ...currentCalendar.officeClosedDates])];
  const differingWeekdays = [...new Set([...saved.workingDays, ...currentCalendar.workingDays])]
    .filter(day => saved.workingDays.includes(day) !== currentCalendar.workingDays.includes(day));
  // Compare date sets without expanding a potentially multi-year request.
  let changed = countWorkingDays({ startDate, endDate, workingDays: differingWeekdays, officeClosedDates: closures }) > 0;
  const savedClosures = new Set(saved.officeClosedDates);
  const currentClosures = new Set(currentCalendar.officeClosedDates);
  for (const date of closures) {
    if (date < startDate || date > endDate) continue;
    const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay() || 7;
    const wasCounted = saved.workingDays.includes(weekday) && !savedClosures.has(date);
    const isCounted = currentCalendar.workingDays.includes(weekday) && !currentClosures.has(date);
    if (wasCounted !== isCounted) changed = true;
  }
  if (changed) throw new AppError("Leave calendar changed; request remains Pending for review", 409);
};

export const getAccruedPaidDays = ({ joinDate, asOfDate = getTodayIST() }) => {
  if (joinDate === null || joinDate === undefined || joinDate === "") {
    throw new AppError("Employee joining date is not set yet", 409);
  }
  if (!isDateOnly(joinDate) || !isDateOnly(asOfDate)) {
    throw new AppError("Provide valid joining and balance dates", 400);
  }
  if (asOfDate < joinDate) return 0;

  const [joinYear, joinMonth] = joinDate.split("-").map(Number);
  const [year, month] = asOfDate.split("-").map(Number);

  // One on joining, then one for each following calendar month's 1st.
  return 1 + (year - joinYear) * 12 + (month - joinMonth);
};

export const calculateLeaveBalance = ({
  joinDate,
  paidUsedDays,
  asOfDate = getTodayIST(),
}) => {
  // The service must supply verified approved paid usage, including history.
  if (!Number.isInteger(paidUsedDays) || paidUsedDays < 0) {
    throw new AppError("Provide verified approved paid-leave usage", 400);
  }

  const paidAccruedDays = getAccruedPaidDays({ joinDate, asOfDate });
  const paidAvailableDays = paidAccruedDays - paidUsedDays;

  if (paidAvailableDays < 0) {
    throw new AppError(
      "Approved paid usage exceeds accrued leave; check the records",
      409,
    );
  }

  return {
    asOfDate,
    paidAccruedDays,
    paidUsedDays,
    paidAvailableDays,
    permissionUnlimited: true,
    permissionPaid: false,
  };
};

export const calculateMonthlyUsage = ({ year, requests, workingDays, officeClosedDates = [] }) => {
  if (!Number.isInteger(year) || year < 1 || year > 9999) {
    throw new AppError("Enter a valid usage year", 400);
  }
  const yearText = String(year).padStart(4, "0");
  const months = Array.from({ length: 12 }, (_, index) => ({ month: index + 1, paidApprovedDays: 0 }));

  // The caller supplies only this employee's Approved Paid Leave records.
  for (const leave of requests) {
    const snapshotCalendar = getLeaveCalendar(leave);
    if (leave.endDate < `${yearText}-01-01` || leave.startDate > `${yearText}-12-31`) continue;

    if (leave.startDate.slice(0, 7) === leave.endDate.slice(0, 7)) {
      // Preserve the approved count instead of recalculating past calendar rules.
      months[Number(leave.startDate.slice(5, 7)) - 1].paidApprovedDays += leave.days;
      continue;
    }

    const calendar = snapshotCalendar ?? { workingDays, officeClosedDates };
    const countedDays = countWorkingDays({ startDate: leave.startDate, endDate: leave.endDate, ...calendar });
    if (countedDays !== leave.days) {
      throw new AppError("Calendar differs from approved leave; reconcile monthly usage", 409);
    }

    // Split into at most twelve month intersections, never individual dates.
    for (const month of months) {
      const monthStart = `${yearText}-${String(month.month).padStart(2, "0")}-01`;
      const end = new Date(`${monthStart}T00:00:00.000Z`);
      end.setUTCMonth(end.getUTCMonth() + 1);
      end.setUTCDate(0);
      const monthEnd = end.toISOString().slice(0, 10);
      const startDate = leave.startDate > monthStart ? leave.startDate : monthStart;
      const endDate = leave.endDate < monthEnd ? leave.endDate : monthEnd;
      if (startDate <= endDate) {
        month.paidApprovedDays += snapshotCalendar
          ? countLeaveDaysInRange({ leave, from: monthStart, to: monthEnd })
          : countWorkingDays({ startDate, endDate, ...calendar });
      }
    }
  }
  return { year, months, totalPaidApprovedDays: months.reduce((total, month) => total + month.paidApprovedDays, 0) };
};
