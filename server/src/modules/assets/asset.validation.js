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

const parse = (schema, input, message = "Invalid asset category input") => {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new AppError(
      message,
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

const assetNameSchema = z.string().trim().transform(value => value.replace(/\s+/g, " "))
  .pipe(z.string().min(1, "Asset name is required").max(200));
const categoryIdSchema = z.string().regex(/^[a-f\d]{24}$/i, "Enter a valid category ID");
const serialSchema = z.string().trim().min(1, "Serial number cannot be blank").max(200).nullable();
const assetInputSchema = z.object({
  name: assetNameSchema,
  categoryId: categoryIdSchema,
  serialNumber: serialSchema.optional(),
}).strict();
const assetUpdateSchema = assetInputSchema.partial().refine(
  data => Object.values(data).some(value => value !== undefined), "Provide asset details to update",
);
const assetQuerySchema = querySchema.omit({ includeInactive: true }).extend({
  search: z.string().trim().max(200).optional(),
  categoryId: categoryIdSchema.optional(),
  assignmentStatus: z.enum(["available", "assigned"]).optional(),
  employeeId: categoryIdSchema.optional(),
}).strict().refine(
  data => !(data.assignmentStatus === "available" && data.employeeId),
  "Available equipment cannot have a current employee filter",
);

export const parseAssetInput = input => parse(assetInputSchema, input, "Invalid asset input");
export const parseAssetUpdate = input => parse(assetUpdateSchema, input, "Invalid asset input");
export const parseAssetQuery = (input = {}) => parse(assetQuerySchema, input, "Invalid asset filters");

export const parseAssignmentInput = input => parse(
  z.object({ employeeId: categoryIdSchema }).strict(), input, "Invalid assignment input",
);

export const parseAssetRecovery = input => parse(z.object({
  assignmentId: categoryIdSchema,
  received: z.literal(true),
  reason: z.string().trim().min(1).max(1000),
}).strict(), input, "Confirm receipt and provide a valid assignment and recovery reason");
export const parseOwnAssetQuery = (input = {}) => parse(
  querySchema.omit({ includeInactive: true }), input, "Invalid equipment list filters",
);

const requestTextSchema = z.string().trim().min(1).max(1000);
const requestInputSchema = z.object({
  categoryId: categoryIdSchema,
  description: requestTextSchema,
}).strict();
const requestQuerySchema = querySchema.omit({ includeInactive: true }).extend({
  type: z.enum(["new", "repair", "return"]).optional(),
  status: z.enum(["pending", "approved", "rejected", "cancelled", "completed"]).optional(),
  categoryId: categoryIdSchema.optional(),
}).strict();
const adminRequestQuerySchema = requestQuerySchema.extend({ employeeId: categoryIdSchema.optional() });
const decisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  remark: requestTextSchema.optional(),
}).strict().refine(data => data.decision !== "rejected" || Boolean(data.remark), "A rejection reason is required");
const cancellationSchema = z.object({}).strict();

export const parseAssetRequestInput = input => parse(requestInputSchema, input, "Invalid equipment request");
export const parseAssetRequestQuery = (input = {}, admin = false) => parse(
  admin ? adminRequestQuerySchema : requestQuerySchema, input, "Invalid equipment request filters",
);
export const parseAssetRequestDecision = input => parse(decisionSchema, input, "Invalid equipment request decision");
export const parseAssetRequestCancellation = (input = {}) => parse(cancellationSchema, input, "Cancellation accepts no fields");

const completionSchema = z.object({
  assetId: z.string().regex(/^[a-f\d]{24}$/i, "Enter a valid asset ID"),
}).strict();
const receiptSchema = z.object({ received: z.literal(true) }).strict();
export const parseAssetRequestCompletion = (input, type = "new") => parse(
  type === "repair" ? cancellationSchema : type === "return" ? receiptSchema : completionSchema,
  type === "repair" && input === undefined ? {} : input,
  "Invalid request completion",
);

const assignedAssetInputSchema = z.object({ type: z.enum(["repair", "return"]), description: requestTextSchema }).strict();
export const parseAssignedAssetRequestInput = input => parse(assignedAssetInputSchema, input, "Invalid asset request");
