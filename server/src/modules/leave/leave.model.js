import mongoose from "mongoose";
import { isDateOnly } from "../../utils/dates.js";
import { storedFileSchema } from "../../utils/storedFileSchema.js";

const attachmentSchema = storedFileSchema.clone();
attachmentSchema.add({
  uploadedAt: { type: Date, required: true, default: Date.now },
});

// Private calculation evidence; business consistency is checked by the service.
const calendarSnapshotSchema = new mongoose.Schema(
  {
    version: { type: Number, required: true, enum: [1] },
    departmentId: { type: mongoose.Schema.Types.ObjectId, required: true },
    workingDays: { type: [Number], required: true, default: undefined },
    officeClosedDates: { type: [String], required: true, default: undefined },
    capturedAt: { type: Date, required: true },
  },
  { _id: false },
);

// Embedded delivery work is committed with the decision, never sent inside its transaction.
const decisionEmailSchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ["queued", "sending", "sent", "failed", "uncertain"],
      required: true,
    },
    to: { type: String, default: null },
    fullName: { type: String, default: null },
    attempts: { type: Number, default: 0, min: 0 },
    nextAttemptAt: { type: Date, default: null },
    claimToken: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    // Fixed codes only: provider errors can contain addresses/credentials.
    failureCode: {
      type: String,
      enum: [
        "invalid_message",
        "rejected",
        "delivery_failed",
        "outcome_unknown",
        null,
      ],
      default: null,
    },
  },
  { _id: false },
);

const leaveSchema = new mongoose.Schema(
  {
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      required: true,
    },
    type: {
      type: String,
      enum: ["paid", "permission"],
      required: true,
    },
    // Guard stored date format too; future/range rules remain in request validation.
    startDate: {
      type: String,
      required: true,
      validate: {
        validator: isDateOnly,
        message: "Enter a valid start date (YYYY-MM-DD)",
      },
    },
    endDate: {
      type: String,
      required: true,
      validate: {
        validator: isDateOnly,
        message: "Enter a valid end date (YYYY-MM-DD)",
      },
    },
    // The service calculates whole working days, excluding days off/closures.
    days: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Leave days must be whole days",
      },
    },
    reason: { type: String, required: true, trim: true },
    attachment: { type: attachmentSchema, default: null, select: false },
    calendarSnapshot: {
      type: calendarSnapshotSchema,
      default: null,
      select: false,
    },
    decisionEmail: { type: decisionEmailSchema, default: null, select: false },
    status: {
      type: String,
      enum: ["pending", "approved", "rejected", "cancelled"],
      default: "pending",
      required: true,
    },
    // Filled when an Admin approves or rejects the request.
    decidedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      default: null,
    },
    decidedAt: { type: Date, default: null },
    remark: { type: String, trim: true, default: null },
  },
  { timestamps: true },
);

// Support employee overlap/history queries and the Admin review queue.
leaveSchema.index({ employeeId: 1, status: 1, startDate: 1, endDate: 1 });
leaveSchema.index({ employeeId: 1, createdAt: -1 });
leaveSchema.index({ status: 1, createdAt: -1 });
leaveSchema.index(
  { "decisionEmail.status": 1, "decisionEmail.nextAttemptAt": 1 },
  { partialFilterExpression: { "decisionEmail.status": "queued" } },
);

// Ownership, balance checks, and allowed status transitions belong in the service.
export const Leave = mongoose.model("Leave", leaveSchema);
