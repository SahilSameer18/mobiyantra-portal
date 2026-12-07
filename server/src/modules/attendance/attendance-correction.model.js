import mongoose from 'mongoose';

export const attendanceCorrectionStatuses = ['pending', 'approved', 'rejected'];

const attendanceCorrectionSchema = new mongoose.Schema({
  attendanceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Attendance', required: true },
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  date: { type: String, required: true },
  originalPunchInAt: { type: Date, required: true },
  originalPunchOutAt: { type: Date, default: null },
  punchInAt: { type: Date, default: null },
  punchOutAt: { type: Date, default: null },
  reason: { type: String, required: true, trim: true, maxlength: 500 },
  status: { type: String, enum: attendanceCorrectionStatuses, default: 'pending', required: true },
  decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
  decidedAt: { type: Date, default: null },
  remark: { type: String, trim: true, maxlength: 500, default: null },
}, { timestamps: true });

attendanceCorrectionSchema.index(
  { attendanceId: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' } },
);
attendanceCorrectionSchema.index({ employeeId: 1, createdAt: -1, _id: -1 });
attendanceCorrectionSchema.index({ status: 1, createdAt: -1, _id: -1 });

export const AttendanceCorrection = mongoose.model('AttendanceCorrection', attendanceCorrectionSchema);
