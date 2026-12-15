import { z } from "zod";
import { AppError } from "../../utils/AppError.js";
import { getTodayIST, isDateOnly } from "../../utils/dates.js";

export const addDashboardDays = (date, days) =>
  new Date(Date.parse(`${date}T00:00:00.000Z`) + days * 86400000)
    .toISOString()
    .slice(0, 10);

export const parseDashboardQuery = (
  query = {},
  { week = false, now = new Date() } = {},
) => {
  const schema = week
    ? z.object({ date: z.string().refine(isDateOnly).optional() }).strict()
    : z.object({}).strict();
  const parsed = schema.safeParse(query);
  if (!parsed.success) throw new AppError("Invalid Dashboard filters", 400);
  const selectedDate = parsed.data.date ?? getTodayIST(now);
  const weekday = new Date(`${selectedDate}T00:00:00.000Z`).getUTCDay() || 7;
  const from = addDashboardDays(selectedDate, 1 - weekday),
    to = addDashboardDays(from, 6);
  if (
    !isDateOnly(from) ||
    !isDateOnly(to) ||
    from < "0001-01-01" ||
    to > "9999-12-31"
  ) {
    throw new AppError("Select a date with a supported complete week", 400);
  }
  return { from, to, selectedDate };
};