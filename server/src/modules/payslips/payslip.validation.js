import { z } from "zod";
import mongoose from "mongoose";
import { AppError } from "../../utils/AppError.js";
import { getTodayIST } from "../../utils/dates.js";

// Request IDs are strings. Internal snapshots may contain actual ObjectIds.
const idSchema = z.string().regex(/^[a-f\d]{24}$/i, "Enter a valid ID");
const storedIdSchema = z.custom(
  (value) => mongoose.isObjectIdOrHexString(value),
  "Enter a valid stored ID",
);
const yearSchema = z.number().int().min(1).max(9999);
const monthSchema = z.number().int().min(1).max(12);
const versionSchema = z.number().int().min(1);
const reasonSchema = z.string().trim().min(1, "A reason is required").max(1000);

// Multipart/query values arrive as text; reject booleans, arrays and exponent syntax.
const numericText = z.string().max(16).regex(/^\d+$/).transform(Number);
const numericInput = z.union([z.number(), numericText]);
const pageSchema = z
  .number()
  .int()
  .min(1)
  .max(Math.floor(Number.MAX_SAFE_INTEGER / 100));
const limitSchema = z.number().int().min(1).max(100);
const pageQuery = numericText.pipe(pageSchema).default(1);
const limitQuery = numericText.pipe(limitSchema).default(20);

function parse(schema, input, message, statusCode = 400) {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new AppError(
      message,
      statusCode,
      result.error.issues.map((issue) => ({
        field: issue.path.join(".") || "request",
        message: issue.message,
      })),
    );
  }
  return result.data;
}

// Validate IDs before a service queries the account or record.
export function parsePayslipId(value) {
  return parse(idSchema, value, "Invalid Payslip/account ID");
}

// The office month changes at IST midnight, regardless of the server timezone.
// now is an internal test argument, never an HTTP field.
export function isPermittedPayslipPeriod(year, month, now = new Date()) {
  if (
    !yearSchema.safeParse(year).success ||
    !monthSchema.safeParse(month).success
  )
    return false;
  const [currentYear, currentMonth] = getTodayIST(now).split("-").map(Number);
  return year < currentYear || (year === currentYear && month <= currentMonth);
}

// Only text fields are parsed here. Shared multipart middleware separately
// requires and validates the PDF field named file.
export function parsePayslipPublication(input, { now } = {}) {
  const result = parse(
    z
      .object({
        employeeId: idSchema,
        year: numericInput.pipe(yearSchema),
        month: numericInput.pipe(monthSchema),
      })
      .strict(),
    input,
    "Invalid Payslip publication",
  );
  if (!isPermittedPayslipPeriod(result.year, result.month, now)) {
    throw new AppError(
      "Payslips may only be published for past or current IST months",
      400,
    );
  }
  return result;
}

// Corrections and withdrawal require a reason; they cannot retarget a record.
export const parsePayslipCorrection = (input) =>
  parse(
    z.object({ correctionReason: reasonSchema }).strict(),
    input,
    "Invalid Payslip correction",
  );
export const parsePayslipWithdrawal = (input) =>
  parse(
    z.object({ reason: reasonSchema }).strict(),
    input,
    "Invalid Payslip withdrawal",
  );
export const parsePayslipRepublication = (input) =>
  parse(
    z.object({}).strict(),
    input === undefined ? {} : input,
    "Invalid Payslip republication",
  );

const listQuerySchema = z
  .object({
    year: numericText.pipe(yearSchema).optional(),
    month: numericText.pipe(monthSchema).optional(),
    page: pageQuery,
    limit: limitQuery,
  })
  .strict();

// Employees cannot select another employee or include withdrawn records.
export function parsePayslipListQuery(input = {}, { admin = false } = {}) {
  const schema =
    admin === true
      ? listQuerySchema
          .extend({
            employeeId: idSchema.optional(),
            status: z.enum(["published", "withdrawn"]).optional(),
          })
          .strict()
      : listQuerySchema;
  const result = parse(schema, input, "Invalid Payslip list filters");
  if (result.month !== undefined && result.year === undefined)
    throw new AppError("A month filter requires a year", 400);
  return result;
}

// Older PDFs are Admin-only. download changes disposition, not access rights.
export function parsePayslipFileQuery(input = {}, { admin = false } = {}) {
  const result = parse(
    z
      .object({
        version: numericText.pipe(versionSchema).optional(),
        download: z
          .enum(["true", "false"])
          .transform((value) => value === "true")
          .default(false),
      })
      .strict(),
    input,
    "Invalid Payslip file options",
  );
  if (result.version !== undefined && admin !== true)
    throw new AppError("Only Admin may select retained Payslip versions", 403);
  return result;
}

// Admin detail pages bound version and action history independently.
export function parsePayslipDetailQuery(input = {}, { admin = false } = {}) {
  return parse(
    admin === true
      ? z.object({ historyPage: pageQuery, historyLimit: limitQuery }).strict()
      : z.object({}).strict(),
    input,
    "Invalid Payslip detail filters",
  );
}
export function validatePayslipHistoryPagination(input = {}) {
  return parse(
    z
      .object({
        historyPage: pageSchema.default(1),
        historyLimit: limitSchema.default(20),
      })
      .strict(),
    input,
    "Invalid Payslip history pagination",
  );
}

// These schemas validate server-built storage metadata, not PDF bytes.
// Actual file parsing stays in the existing shared upload/storage helpers.
const storedFileSchema = z
  .object({
    storageKey: z
      .string()
      .regex(
        /^cld:v1:(development|test|production):payslip:[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/,
      ),
    mimeType: z.literal("application/pdf"),
    sizeBytes: z
      .number()
      .int()
      .min(1)
      .max(5 * 1024 * 1024),
  })
  .strict();
const storedVersionSchema = z
  .object({
    number: versionSchema,
    file: storedFileSchema,
    uploadedBy: storedIdSchema,
    uploadedAt: z.date(),
    correctionReason: reasonSchema.nullable().default(null),
  })
  .strict();
const storedActionSchema = z
  .object({
    action: z.enum(["published", "corrected", "withdrawn", "republished"]),
    version: versionSchema,
    actorId: storedIdSchema,
    at: z.date(),
    reason: reasonSchema.nullable().default(null),
  })
  .strict();
const recordSchema = z.object({
  _id: storedIdSchema.optional(),
  employeeId: storedIdSchema,
  year: yearSchema,
  month: monthSchema,
  companySnapshot: z.object({
    companyId: storedIdSchema,
    name: z.string().trim().min(1),
  }),
  status: z.enum(["published", "withdrawn"]),
  currentVersion: versionSchema,
  publishedAt: z.date(),
  publishedBy: storedIdSchema,
  withdrawnAt: z.date().nullable().default(null),
  withdrawnBy: storedIdSchema.nullable().default(null),
  withdrawalReason: reasonSchema.nullable().default(null),
  versions: z.array(storedVersionSchema).min(1),
  history: z.array(storedActionSchema).min(1),
  createdAt: z.date().optional(),
  updatedAt: z.date().optional(),
  __v: z.number().int().min(0).optional(),
});

// Versions are append-only and sequential; corrections retain distinct old files.
function validateVersions(record) {
  const keys = new Set();
  if (record.versions.length !== record.currentVersion)
    throw new AppError("Payslip revision records need reconciliation", 409);
  for (const [index, version] of record.versions.entries()) {
    const reasonMissing =
      version.number > 1 && version.correctionReason === null;
    const initialHasReason =
      version.number === 1 && version.correctionReason !== null;
    if (
      version.number !== index + 1 ||
      keys.has(version.file.storageKey) ||
      reasonMissing ||
      initialHasReason
    ) {
      throw new AppError(
        "Payslip versions must be sequential, distinct and have correction reasons",
        409,
      );
    }
    keys.add(version.file.storageKey);
  }
}

// Replay actions to verify that a hidden correction cannot silently republish.
function validateHistory(record) {
  let state = null;
  let version = 0;
  for (const entry of record.history) {
    const needsReason = ["corrected", "withdrawn"].includes(entry.action);
    if (needsReason !== (entry.reason !== null))
      throw new AppError("Payslip action reason is inconsistent", 409);
    if (entry.action === "published" && state === null && entry.version === 1) {
      state = "published";
      version = 1;
    } else if (
      entry.action === "corrected" &&
      state !== null &&
      entry.version === version + 1
    ) {
      version++;
    } else if (
      entry.action === "withdrawn" &&
      state === "published" &&
      entry.version === version
    ) {
      state = "withdrawn";
    } else if (
      entry.action === "republished" &&
      state === "withdrawn" &&
      entry.version === version
    ) {
      state = "published";
    } else {
      throw new AppError(
        "Payslip action history has an invalid transition",
        409,
      );
    }
  }
  if (state !== record.status || version !== record.currentVersion)
    throw new AppError("Payslip history does not match its current state", 409);
}

// Mutation services must validate the complete candidate before persistence.
// Mongoose schema/query validators alone cannot enforce cross-field history rules.
export function validatePayslipRecord(input, { now } = {}) {
  const record = parse(
    recordSchema,
    input,
    "Payslip records need reconciliation",
    409,
  );
  if (!isPermittedPayslipPeriod(record.year, record.month, now))
    throw new AppError("Payslip salary period is invalid", 409);
  validateVersions(record);
  validateHistory(record);
  const hasWithdrawal =
    record.withdrawnAt !== null &&
    record.withdrawnBy !== null &&
    record.withdrawalReason !== null;
  const hasAnyWithdrawal =
    record.withdrawnAt !== null ||
    record.withdrawnBy !== null ||
    record.withdrawalReason !== null;
  if (
    (record.status === "withdrawn" && !hasWithdrawal) ||
    (record.status === "published" && hasAnyWithdrawal)
  ) {
    throw new AppError(
      "Payslip withdrawal fields do not match its status",
      409,
    );
  }
  return record;
}

// Validate durable upload-intent context for initial publication vs. correction.
// Keeps mode, IST period, and expected state/revision rules in the validation file.
export function parsePayslipUploadIntent(input, { now } = {}) {
  const data = parse(
    z
      .object({
        mode: z.enum(["initial", "correction"]),
        year: yearSchema,
        month: monthSchema,
        expectedVersion: z.number().int().min(0),
        expectedStatus: z.enum(["published", "withdrawn"]).nullable(),
      })
      .strict(),
    input,
    "Invalid Payslip upload intent",
  );
  if (!isPermittedPayslipPeriod(data.year, data.month, now)) {
    throw new AppError(
      "Payslips may only be uploaded for past or current IST months",
      400,
    );
  }
  if (
    data.mode === "initial" &&
    (data.expectedVersion !== 0 || data.expectedStatus !== null)
  ) {
    throw new AppError(
      "Initial Payslip upload must expect version 0 and no prior status",
      409,
    );
  }
  if (
    data.mode === "correction" &&
    (data.expectedVersion < 1 || data.expectedStatus === null)
  ) {
    throw new AppError(
      "Correction Payslip upload must target an existing version and status",
      409,
    );
  }
  return data;
}
