import mongoose from "mongoose";

const assetSchema = new mongoose.Schema(
  {
    assetTag: {
      type: String,
      required: true,
      immutable: true,
      match: /^AST-\d{6,}$/,
    },
    name: {
      type: String,
      required: true,
      maxlength: 200,
      set: (value) =>
        typeof value === "string" ? value.replace(/\s+/g, " ").trim() : value,
    },
    categoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AssetCategory",
      required: true,
    },
    serialNumber: {
      type: String,
      trim: true,
      maxlength: 200,
      default: null,
      validate: {
        validator: (value) => value === null || value.length > 0,
        message: "Serial number cannot be blank",
      },
    },
    currentAssignmentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AssetAssignment",
      default: null,
    },
  },
  { timestamps: true },
);

assetSchema.index({ assetTag: 1 }, { unique: true });
assetSchema.index({ createdAt: -1, _id: -1 });
assetSchema.index({ categoryId: 1, createdAt: -1, _id: -1 });
assetSchema.index({ currentAssignmentId: 1 });

export const Asset = mongoose.model("Asset", assetSchema);
