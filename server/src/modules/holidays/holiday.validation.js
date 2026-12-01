import { z } from "zod";
import { AppError } from "../../utils/AppError.js";
import { isDateOnly } from "../../utils/dates.js";

const dateSchema = z.string().refine(isDateOnly, "Enter a valid date (YYYY-MM-DD)");
const holidaySchema = z.object({
  // Normalize whitespace before checking length and the database uniqueness rule.
  name: z.string().trim().transform(value => value.replace(/\s+/g, " "))
    .pipe(z.string().min(1, "Holiday name is required").max(200)),
  date: dateSchema,
  category: z.string().trim().min(1).max(100).nullable().optional(),
  officeClosed: z.boolean(),
}).strict();

const rangeSchema = z.object({
  from: dateSchema.optional(),
  to: dateSchema.optional(),
}).strict();

const holidayUpdateSchema = holidaySchema.partial().refine(
  (data) => Object.values(data).some((value) => value !== undefined),
  "Provide at least one holiday field to update",
);

export const parseHolidayUpdate = (input) => {
  const result = holidayUpdateSchema.safeParse(input);
  if (!result.success) {
    throw new AppError("Invalid holiday changes", 400, result.error.issues.map((issue) => ({
      field: issue.path.join(".") || "body", message: issue.message,
    })));
  }
  return result.data;
};

export const parseHolidayInput = (input) => {
  const result = holidaySchema.safeParse(input);
  if (!result.success) {
    throw new AppError("Invalid holiday details", 400, result.error.issues.map((issue) => ({
      field: issue.path.join(".") || "body", message: issue.message,
    })));
  }
  return { ...result.data, category: result.data.category ?? null };
};

export const parseHolidayQuery = (input = {}) => {
  const result = rangeSchema.safeParse(input);
  if (!result.success) throw new AppError("Enter valid holiday date filters", 400);
  const { from, to } = result.data;
  if (from && to && from > to) {
    throw new AppError("Filter end date cannot be before start date", 400);
  }
  return result.data;
};
