import { z } from "zod";
import { AppError } from "../../utils/AppError.js";
import { validateLeaveDates } from "./leave.dates.js";

const leaveRequestSchema = z.object({
  type: z.enum(["paid", "permission"]),
  startDate: z.string(),
  endDate: z.string(),
  reason: z.string().trim().min(1, "Reason is required"),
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
