import { z } from "zod";
import { AppError } from "../../utils/AppError.js";

const nameSchema = z
  .string()
  .trim()
  .transform((value) => value.replace(/\s+/g, " "))
  .pipe(z.string().min(1, "Category name is required").max(100));
const createSchema = z.object({ name: nameSchema }).strict();
const updateSchema = z
  .object({
    name: nameSchema.optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) => Object.values(data).some((value) => value !== undefined),
    "Provide a category name or active flag to update",
  );

const positiveInteger = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number);
const querySchema = z
  .object({
    includeInactive: z
      .enum(["true", "false"])
      .transform((value) => value === "true")
      .default(false),
    page: positiveInteger
      .pipe(
        z
          .number()
          .int()
          .min(1)
          .max(Math.floor(Number.MAX_SAFE_INTEGER / 100)),
      )
      .default(1),
    limit: positiveInteger.pipe(z.number().int().min(1).max(100)).default(20),
  })
  .strict();

const parse = (schema, input) => {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new AppError(
      "Invalid asset category input",
      400,
      result.error.issues.map((issue) => ({
        field: issue.path.join(".") || "request",
        message: issue.message,
      })),
    );
  }
  return result.data;
};

export const parseCategoryInput = (input) => parse(createSchema, input);
export const parseCategoryUpdate = (input) => parse(updateSchema, input);
export const parseCategoryQuery = (input = {}) => parse(querySchema, input);
