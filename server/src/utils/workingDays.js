import { AppError } from "./AppError.js";
import { isDateOnly } from "./dates.js";

const getWorkingCalendar = (workingDays, officeClosedDates) => {
  if (
    !Array.isArray(workingDays) ||
    [...workingDays].some((day) => !Number.isInteger(day) || day < 1 || day > 7)
  ) {
    throw new AppError("Provide valid department working days", 400);
  }
  if (
    !Array.isArray(officeClosedDates) ||
    [...officeClosedDates].some((day) => !isDateOnly(day))
  ) {
    throw new AppError("Provide valid office closure dates", 400);
  }

  return {
    weekdays: new Set(workingDays),
    closures: new Set(officeClosedDates),
  };
};

// workingDays uses Monday = 1 through Sunday = 7.
// Pass only holiday dates whose officeClosed flag is true.
export const isWorkingDay = ({ date, workingDays, officeClosedDates = [] }) => {
  if (!isDateOnly(date)) {
    throw new AppError("Enter a valid calendar date", 400);
  }
  const { weekdays, closures } = getWorkingCalendar(
    workingDays,
    officeClosedDates,
  );
  const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay() || 7;
  return weekdays.has(weekday) && !closures.has(date);
};

export const countWorkingDays = ({
  startDate,
  endDate,
  workingDays,
  officeClosedDates = [],
}) => {
  if (!isDateOnly(startDate) || !isDateOnly(endDate) || endDate < startDate) {
    throw new AppError("Provide a valid date range", 400);
  }

  // Validate once, then count full weeks without looping through every date.
  const { weekdays, closures } = getWorkingCalendar(
    workingDays,
    officeClosedDates,
  );
  const start = new Date(`${startDate}T00:00:00.000Z`);
  const end = new Date(`${endDate}T00:00:00.000Z`);
  const totalDays = (end.getTime() - start.getTime()) / 86400000 + 1;
  let days = Math.floor(totalDays / 7) * weekdays.size;

  // A partial week contains at most six dates.
  for (let offset = 0; offset < totalDays % 7; offset += 1) {
    const weekday = (start.getUTCDay() + offset) % 7 || 7;
    if (weekdays.has(weekday)) days += 1;
  }

  // Subtract each distinct closure only if it was a scheduled day in this range.
  for (const date of closures) {
    if (date < startDate || date > endDate) continue;
    const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay() || 7;
    if (weekdays.has(weekday)) days -= 1;
  }

  return days;
};
