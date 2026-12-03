import mongoose from "mongoose";

const requestSchema = new mongoose.Schema(
  {
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      required: true,
      immutable: true,
    },
    type: { type: String, enum: ["new", "repair", "return"], required: true, immutable: true },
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
    assetId: { type: mongoose.Schema.Types.ObjectId, ref: "Asset", default: null,
      required: function () { return ["repair", "return"].includes(this.type); } },
    assignmentId: { type: mongoose.Schema.Types.ObjectId, ref: "AssetAssignment", default: null,
      required: function () { return ["repair", "return"].includes(this.type); } },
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

// One shared slot covers repairs and future returns; approval does not release it.
requestSchema.index({ assetId: 1 }, {
  unique: true,
  name: "one_open_service_request_per_asset",
  partialFilterExpression: {
    type: { $in: ["repair", "return"] },
    status: { $in: ["pending", "approved"] },
  },
});

export const AssetRequest = mongoose.model("AssetRequest", requestSchema);
