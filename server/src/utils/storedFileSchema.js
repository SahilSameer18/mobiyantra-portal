import mongoose from "mongoose";

// Shared private metadata shape, not a collection or public response schema.
export const storedFileSchema = new mongoose.Schema(
  {
    storageKey: { type: String, required: true, maxlength: 250 },
    mimeType: {
      type: String,
      required: true,
      enum: ["image/jpeg", "image/png", "application/pdf"],
    },
    sizeBytes: {
      type: Number,
      required: true,
      min: 1,
      max: 5 * 1024 * 1024,
      validate: Number.isSafeInteger,
    },
  },
  { _id: false },
);
