import {
  applyDirectAttendanceCorrection, decideAttendanceCorrection, getTodayAttendance, listAdminCorrections,
  listAdminEmployeeAttendance, listAttendanceHistory,
  listMyCorrections, punchIn, punchOut, submitAttendanceCorrection,
} from './attendance.service.js';
import {
  validateAttendanceHistory, validateCorrectionDecision, validateCorrectionList, validateCorrectionRequest, validatePunchIn,
} from './attendance.validation.js';

export async function createPunchIn(req, res) {
  const data = await punchIn(req.user.id, validatePunchIn(req.body));
  res.status(201).json({ success: true, message: 'Punch in successful', data });
}

export async function createPunchOut(req, res) {
  const data = await punchOut(req.user.id);
  res.json({ success: true, message: 'Punch out successful', data });
}

export async function getMyTodayAttendance(req, res) {
  const data = await getTodayAttendance({ employeeId: req.user.id });
  res.json({ success: true, message: 'Attendance retrieved', data });
}

 export async function getMyAttendanceHistory(req, res) {
  const result = await listAttendanceHistory(req.user.id, validateAttendanceHistory(req.query));
  res.json({ success: true, message: 'Attendance history retrieved', ...result });
}

export async function getEmployeeAttendanceHistory(req, res) {
  const result = await listAdminEmployeeAttendance(req.params.employeeId, validateAttendanceHistory(req.query));
  res.json({ success: true, message: 'Employee attendance history retrieved', ...result });
}

export async function createCorrection(req, res) {
  const { attendanceId, body } = validateCorrectionRequest(req.params.id, req.body);
  const data = await submitAttendanceCorrection(req.user.id, attendanceId, body);
  res.status(201).json({ success: true, message: 'Attendance correction submitted', data });
}

export async function getMyCorrections(req, res) {
  const result = await listMyCorrections(req.user.id, validateCorrectionList(req.query));
  res.json({ success: true, message: 'Attendance correction requests retrieved', ...result });
}

export async function getAdminCorrections(req, res) {
  const result = await listAdminCorrections(validateCorrectionList(req.query));
  res.json({ success: true, message: 'Attendance correction queue retrieved', ...result });
}

export async function decideCorrection(req, res) {
  const { correctionId, body } = validateCorrectionDecision(req.params.id, req.body);
  const data = await decideAttendanceCorrection(req.user.id, correctionId, body);
  res.json({ success: true, message: `Attendance correction ${data.status}`, data });
}

export async function correctAttendanceDirectly(req, res) {
  const { attendanceId, body } = validateCorrectionRequest(req.params.id, req.body);
  const data = await applyDirectAttendanceCorrection(req.user.id, attendanceId, body);
  res.json({ success: true, message: 'Attendance corrected', data });
}
