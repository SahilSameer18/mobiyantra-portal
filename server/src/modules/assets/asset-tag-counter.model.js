import mongoose from "mongoose";

// One internal counter allocates tags. Gaps are allowed; issued numbers are never reused.
const counterSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    value: {
      type: Number,
      required: true,
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
      validate: Number.isSafeInteger,
    },
  },
  { versionKey: false },
);

export const AssetTagCounter = mongoose.model("AssetTagCounter", counterSchema);
