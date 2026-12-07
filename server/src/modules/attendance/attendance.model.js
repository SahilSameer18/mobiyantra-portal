import mongoose from 'mongoose';

const directCorrectionSchema = new mongoose.Schema({
  previousPunchInAt: { type: Date, required: true },
  previousPunchOutAt: { type: Date, default: null },
  punchInAt: { type: Date, required: true },
  punchOutAt: { type: Date, default: null },
  reason: { type: String, required: true, maxlength: 500 },
  correctedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  correctedAt: { type: Date, required: true },
}, { _id: false });

const attendanceSchema = new mongoose.Schema({
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  date: { type: String, required: true },
  punchInAt: { type: Date, required: true },
  punchOutAt: { type: Date, default: null },
  punchOutSource: { type: String, enum: ['automatic'] },
  directCorrections: { type: [directCorrectionSchema], default: undefined, select: false },
}, { timestamps: true });

attendanceSchema.index({ employeeId: 1, date: 1 }, { unique: true });
attendanceSchema.index({ date: 1 }, { partialFilterExpression: { punchOutAt: null } });

export const Attendance = mongoose.model('Attendance', attendanceSchema);
