import mongoose from "mongoose";

const categorySchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      maxlength: 100,
      // Keep scripts using the model consistent with API whitespace normalization.
      set: (value) =>
        typeof value === "string" ? value.replace(/\s+/g, " ").trim() : value,
    },
    isActive: { type: Boolean, required: true, default: true },
  },
  { timestamps: true },
);

// Inactive categories retain their identity/name; concurrent duplicates also conflict.
categorySchema.index(
  { name: 1 },
  {
    unique: true,
    name: "asset_category_name_unique",
    collation: { locale: "en", strength: 2 },
  },
);

export const AssetCategory = mongoose.model("AssetCategory", categorySchema);
