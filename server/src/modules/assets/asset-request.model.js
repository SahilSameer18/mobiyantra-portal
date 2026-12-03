import mongoose from "mongoose";

const requestSchema = new mongoose.Schema(
  {
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      required: true,
      immutable: true,
    },
    type: { type: String, enum: ["new"], required: true, immutable: true },
    categoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AssetCategory",
      required: true,
      immutable: true,
    },
    description: { type: String, required: true, trim: true, maxlength: 1000 },
    status: {
      type: String,
      enum: ["pending", "approved", "rejected", "cancelled", "completed"],
      required: true,
      default: "pending",
    },
    decidedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      default: null,
    },
    decidedAt: { type: Date, default: null },
    remark: { type: String, trim: true, maxlength: 1000, default: null },
    cancelledAt: { type: Date, default: null },
    assetId: { type: mongoose.Schema.Types.ObjectId, ref: "Asset", default: null },
    assignmentId: { type: mongoose.Schema.Types.ObjectId, ref: "AssetAssignment", default: null },
    completedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", default: null },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// Approval keeps the slot occupied until actual fulfillment; retain closed request history.
requestSchema.index(
  { employeeId: 1, categoryId: 1 },
  {
    unique: true,
    name: "one_open_new_request_per_employee_category",
    partialFilterExpression: {
      type: "new",
      status: { $in: ["pending", "approved"] },
    },
  },
);
requestSchema.index({ employeeId: 1, createdAt: -1, _id: -1 });
requestSchema.index({ status: 1, createdAt: -1, _id: -1 });

export const AssetRequest = mongoose.model("AssetRequest", requestSchema);
