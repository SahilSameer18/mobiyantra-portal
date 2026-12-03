import mongoose from 'mongoose';

const authSessionSchema = new mongoose.Schema({
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true, index: true },
  passwordVersion: { type: Number, default: 0 },
  refreshTokenHash: { type: String, select: false },
  refreshGeneration: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true, expires: 0 },
}, { timestamps: { createdAt: true, updatedAt: false } });

export const AuthSession = mongoose.model('AuthSession', authSessionSchema);

export function activeSessionFilter({ sid, sub }) {
  return { _id: sid, employeeId: sub, expiresAt: { $gt: new Date() } };
}

export function matchesPasswordVersion(session, employee) {
  return (session.passwordVersion ?? 0) === (employee.passwordVersion ?? 0);
}
