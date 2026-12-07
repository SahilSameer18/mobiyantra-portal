import mongoose from "mongoose";
import { storedFileSchema } from "../../utils/storedFileSchema.js";

// Database structure only. Period, revision and publication rules are validated
// in payslip.validation.js before a service writes a complete record.
const pdfSchema = storedFileSchema.clone();
pdfSchema.add({
  mimeType: { type: String, required: true, enum: ["application/pdf"] },
});

// Keep every uploaded version in the same monthly record.
const versionSchema = new mongoose.Schema(
  {
    number: { type: Number, required: true, min: 1, immutable: true },
    file: { type: pdfSchema, required: true, immutable: true },
    uploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      required: true,
      immutable: true,
    },
    uploadedAt: { type: Date, required: true, immutable: true },
    correctionReason: { type: String, default: null, immutable: true },
  },
  { _id: false },
);

// Each publication, correction, withdrawal and republication keeps its actor/time.
const actionSchema = new mongoose.Schema(
  {
    action: {
      type: String,
      enum: ["published", "corrected", "withdrawn", "republished"],
      required: true,
      immutable: true,
    },
    version: { type: Number, required: true, min: 1, immutable: true },
    actorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      required: true,
      immutable: true,
    },
    at: { type: Date, required: true, immutable: true },
    reason: { type: String, default: null, immutable: true },
  },
  { _id: false },
);

// Preserve the company recorded at publication after later employee/company edits.
const companySchema = new mongoose.Schema(
  {
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
    },
    name: { type: String, required: true },
  },
  { _id: false },
);

const payslipSchema = new mongoose.Schema(
  {
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      required: true,
      immutable: true,
    },
    year: { type: Number, required: true, min: 1, max: 9999, immutable: true },
    month: { type: Number, required: true, min: 1, max: 12, immutable: true },
    companySnapshot: { type: companySchema, required: true, immutable: true },
    status: {
      type: String,
      enum: ["published", "withdrawn"],
      required: true,
      default: "published",
    },
    currentVersion: { type: Number, required: true, min: 1 },
    publishedAt: { type: Date, required: true },
    publishedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      required: true,
    },
    withdrawnAt: { type: Date, default: null },
    withdrawnBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      default: null,
    },

    // Ordinary queries must not load private file keys or Admin-only history.
    withdrawalReason: { type: String, default: null, select: false },
    versions: {
      type: [versionSchema],
      required: true,
      default: undefined,
      select: false,
    },
    history: {
      type: [actionSchema],
      required: true,
      default: undefined,
      select: false,
    },
  },
  { timestamps: true, optimisticConcurrency: true },
);

// Withdrawal retains the monthly slot. There is deliberately no retention TTL.
payslipSchema.index(
  { employeeId: 1, year: 1, month: 1 },
  {
    unique: true,
    name: "one_payslip_per_employee_period",
  },
);

// Support own published lists and Admin management filters.
payslipSchema.index({ employeeId: 1, status: 1, year: -1, month: -1, _id: -1 });
payslipSchema.index({ status: 1, year: -1, month: -1, _id: -1 });

export const Payslip = mongoose.model("Payslip", payslipSchema);
