import mongoose from "mongoose";
import { storedFileSchema } from "../../utils/storedFileSchema.js";

const photoSchema = storedFileSchema.clone();
photoSchema.add({
  _id: { type: mongoose.Schema.Types.ObjectId, default: () => new mongoose.Types.ObjectId(), immutable: true },
  uploadedAt: { type: Date, required: true, default: Date.now },
});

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
    photos: {
      type: [photoSchema], default: [], select: false,
      validate: [
        { validator: (photos) => photos.length <= 2, message: "A request may have at most two photos" },
        { validator: function (photos) {
          // Updates need explicit Query context and a repair/return-only filter.
          const type = this instanceof mongoose.Query ? this.getFilter().type : this?.type;
          return photos.length === 0 || ['repair', 'return'].includes(type)
            || (Array.isArray(type?.$in) && type.$in.length > 0 && type.$in.every(value => ['repair', 'return'].includes(value)));
        }, message: "Only repair/return requests support photos" },
        { validator: (photos) => photos.every((photo) => ['image/jpeg', 'image/png'].includes(photo.mimeType) && photo.sizeBytes <= 2 * 1024 * 1024), message: "Invalid request photo" },
      ],
    },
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
    // Recovery records Admin's physical receipt without rewriting an earlier decision.
    recovery: {
      type: new mongoose.Schema({
        receivedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", required: true },
        receivedAt: { type: Date, required: true },
        reason: { type: String, required: true, maxlength: 1000 },
      }, { _id: false }),
      default: null,
    },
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
