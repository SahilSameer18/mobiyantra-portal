import mongoose from "mongoose";

const assignmentSchema = new mongoose.Schema({
  assetId: { type: mongoose.Schema.Types.ObjectId, ref: "Asset", required: true, immutable: true },
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", required: true, immutable: true },
  assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", required: true, immutable: true },
  assignedAt: { type: Date, required: true, default: Date.now, immutable: true },
  returnedAt: { type: Date, default: null },
  returnedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", default: null },
  returnMethod: { type: String, enum: ['admin_recovery'], default: null },
  returnReason: { type: String, maxlength: 1000, default: null },
}, { timestamps: true });

// Closed assignments stay as history; at most one open assignment can exist per item.
assignmentSchema.index({ assetId: 1 }, {
  unique: true,
  partialFilterExpression: { returnedAt: null },
  name: "one_open_assignment_per_asset",
});
assignmentSchema.index({ employeeId: 1, returnedAt: 1, assignedAt: -1, _id: -1 });

export const AssetAssignment = mongoose.model("AssetAssignment", assignmentSchema);
