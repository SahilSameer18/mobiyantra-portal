import mongoose from "mongoose";
import { storedFileSchema } from "../../utils/storedFileSchema.js";

export const operationIdPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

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
      enum: ["leave", "assets"],
      required: true,
      immutable: true,
    },
    requestId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      immutable: true,
    },
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
      required: true,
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
  const purpose =
    this.module === "leave" ? "leaveAttachment" : "assetRequestPhoto";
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
});

export const FileOperation = mongoose.model("FileOperation", schema);
