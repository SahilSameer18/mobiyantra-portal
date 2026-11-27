import { AppError } from "../../utils/AppError.js";
import { getTodayIST, isDateOnly } from "../../utils/dates.js";

export const validateLeaveDates = (
  { startDate, endDate },
  now = new Date(),
) => {
  if (!isDateOnly(startDate)) {
    throw new AppError("Enter a valid start date (YYYY-MM-DD)", 400);
  }
  if (!isDateOnly(endDate)) {
    throw new AppError("Enter a valid end date (YYYY-MM-DD)", 400);
  }
  if (endDate < startDate) {
    throw new AppError("End date cannot be before start date", 400);
  }

  // Valid YYYY-MM-DD strings can be compared directly in calendar order.
  if (startDate <= getTodayIST(now)) {
    throw new AppError("Leave must start after today", 400);
  }
};
