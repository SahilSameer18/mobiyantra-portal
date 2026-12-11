import mongoose from "mongoose";
import { storedFileSchema } from "../../utils/storedFileSchema.js";

export const operationIdPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

const modulePurpose = {
  leave: "leaveAttachment",
  assets: "assetRequestPhoto",
  payslips: "payslip",
  employees: "profilePhoto",
};

const payslipContextSchema = new mongoose.Schema(
  {
    mode: {
      type: String,
      enum: ["initial", "correction"],
      required: true,
      immutable: true,
    },
    year: { type: Number, required: true, min: 1, max: 9999, immutable: true },
    month: { type: Number, required: true, min: 1, max: 12, immutable: true },
    expectedVersion: { type: Number, required: true, min: 0, immutable: true },
    expectedStatus: {
      type: String,
      enum: ["published", "withdrawn", null],
      default: null,
      immutable: true,
    },
  },
  { _id: false },
);

// A recovery journal, not a public file catalogue. Uncertain work never expires.
const schema = new mongoose.Schema(
  {
    _id: { type: String, required: true, match: operationIdPattern },
    environment: {
      type: String,
      enum: ["development", "test", "production"],
      required: true,
      immutable: true,
    },
    module: {
      type: String,
      enum: ["leave", "assets", "payslips", "employees"],
      required: true,
      immutable: true,
    },
    requestId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      immutable: true,
    },
    // For self-service files, employeeId is both actor and owner. For Payslips, actorId
    // is the Admin uploader while employeeId is the employee recipient.
    actorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      default: null,
      immutable: true,
    },
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      required: true,
      immutable: true,
    },
    payslipContext: {
      type: payslipContextSchema,
      default: null,
      immutable: true,
    },
    file: { type: storedFileSchema, required: true, immutable: true },
    expectedKeys: { type: [String], default: [], immutable: true },
    state: {
      type: String,
      enum: [
        "uploading",
        "unknown",
        "ready",
        "attached",
        "cleanup",
        "deleting",
        "deleted",
      ],
      required: true,
    },
    failure: { type: String, enum: ["upload", "delete", null], default: null },
    attempts: { type: Number, default: 0, min: 0 },
    leaseId: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
  },
  { timestamps: true },
);
schema.index({ "file.storageKey": 1 }, { unique: true });
schema.index({ environment: 1, state: 1, updatedAt: 1 });
schema.pre("validate", function () {
  const purpose = modulePurpose[this.module];
  if (!purpose) {
    this.invalidate("module", "Unsupported file module");
    return;
  }
  if (
    this.file?.storageKey !==
    `cld:v1:${this.environment}:${purpose}:${this._id}`
  ) {
    this.invalidate("file.storageKey", "Operation and stored file must match");
  }
  if (
    this.module === "assets" &&
    (this.file?.mimeType === "application/pdf" ||
      this.file?.sizeBytes > 2 * 1024 * 1024)
  ) {
    this.invalidate("file", "Invalid asset request photo");
  }
  if (this.module === "employees") {
    if (String(this.requestId) !== String(this.employeeId)) {
      this.invalidate("requestId", "Profile photo must belong to the same employee");
    }
    if (
      !["image/jpeg", "image/png"].includes(this.file?.mimeType) ||
      this.file?.sizeBytes > 2 * 1024 * 1024
    ) {
      this.invalidate("file", "Invalid employee profile photo");
    }
  }
  if (this.module === "payslips") {
    if (
      this.file?.mimeType !== "application/pdf" ||
      this.file?.sizeBytes > 5 * 1024 * 1024
    ) {
      this.invalidate("file", "Invalid payslip PDF");
    }
    if (!this.actorId) {
      this.invalidate("actorId", "Payslip uploader actorId is required");
    }
    const ctx = this.payslipContext;
    if (!ctx) {
      this.invalidate("payslipContext", "Payslip upload context is required");
    } else if (
      ctx.mode === "initial" &&
      (ctx.expectedVersion !== 0 || ctx.expectedStatus !== null)
    ) {
      this.invalidate(
        "payslipContext",
        "Initial payslip upload must expect version 0 and null status",
      );
    } else if (
      ctx.mode === "correction" &&
      (ctx.expectedVersion < 1 ||
        !["published", "withdrawn"].includes(ctx.expectedStatus))
    ) {
      this.invalidate(
        "payslipContext",
        "Correction payslip upload must expect an existing version and status",
      );
    }
  }
});

export const FileOperation = mongoose.model("FileOperation", schema);
