import mongoose, { isObjectIdOrHexString } from 'mongoose';
import { AppError } from '../../utils/AppError.js';
import { getTodayIST } from '../../utils/dates.js';
import { Employee } from '../employees/employee.model.js';
import { closeMissedPunchOuts, isPunchOutCutoffReached } from './attendance.auto-punch-out.js';
import { AttendanceCorrection } from './attendance-correction.model.js';
import { Attendance } from './attendance.model.js';

const office = {
  latitude: 28.56942247067536,
  longitude: 77.32354018403984,
  radiusMeters: 100,
  maxAccuracyMeters: 50,
};
const earthRadiusMeters = 6_371_000;
const toRadians = (degrees) => degrees * Math.PI / 180;
const workedMinutesBetween = (start, end) => Math.max(0, Math.floor((end - start) / 60_000));
const attendanceTimeFields = 'punchInAt punchOutAt punchOutSource';

function attendanceDuration({ punchInAt, punchOutAt, punchOutSource }, now) {
  if (punchOutSource === 'automatic') return { dayType: 'half_day', workedMinutes: null };
  const end = punchOutAt ?? now;
  return { workedMinutes: end ? workedMinutesBetween(punchInAt, end) : null };
}

function correctionTimeUpdate({ punchInAt, punchOutAt }, previousPunchOutAt) {
  const update = { $set: { punchInAt } };
  if (punchOutAt?.getTime() !== previousPunchOutAt?.getTime()) {
    update.$set.punchOutAt = punchOutAt;
    update.$unset = { punchOutSource: 1 };
  }
  return update;
}

function distanceFromOffice({ latitude, longitude }) {
  const deltaLatitude = toRadians(latitude - office.latitude);
  const deltaLongitude = toRadians(longitude - office.longitude);
  const haversine = Math.sin(deltaLatitude / 2) ** 2
    + Math.cos(toRadians(office.latitude)) * Math.cos(toRadians(latitude)) * Math.sin(deltaLongitude / 2) ** 2;
  return 2 * earthRadiusMeters * Math.asin(Math.sqrt(Math.min(1, haversine)));
}

export async function punchIn(employeeId, location) {
  if (location.accuracy > office.maxAccuracyMeters) {
    throw new AppError('Location accuracy is too low. Try again with a more accurate reading', 422);
  }
  if (distanceFromOffice(location) > office.radiusMeters) {
    throw new AppError('You are outside the office punch-in range', 403);
  }

  const punchInAt = new Date();
  const date = getTodayIST(punchInAt);
  await Attendance.init();

  try {
    const attendance = await Attendance.create({ employeeId, date, punchInAt });
    return {
      _id: attendance._id,
      date,
      status: 'punched_in',
      punchInAt,
      punchOutAt: null,
      workedMinutes: 0,
    };
  } catch (error) {
    if (error.code === 11000 && error.keyPattern?.employeeId && error.keyPattern?.date) {
      throw new AppError('You have already punched in today', 409);
    }
    throw error;
  }
}

export async function punchOut(employeeId) {
  const punchOutAt = new Date();
  const session = { employeeId, date: getTodayIST(punchOutAt) };
  let attendance;
  if (isPunchOutCutoffReached(punchOutAt, session.date)) {
    await closeMissedPunchOuts(punchOutAt, employeeId);
  } else {
    attendance = await Attendance.findOneAndUpdate(
      { ...session, punchOutAt: null, punchInAt: { $lte: punchOutAt } },
      { $set: { punchOutAt } },
      { returnDocument: 'after' },
    ).lean();
  }

  if (!attendance) {
    const current = await Attendance.findOne(session).select('punchOutAt').lean();
    if (!current) throw new AppError('Punch in before punching out', 409);
    if (current.punchOutAt) throw new AppError('You have already punched out today', 409);
    throw new AppError('Punch out time cannot be before punch in time', 409);
  }

  return {
    _id: attendance._id,
    date: attendance.date,
    status: 'completed',
    punchInAt: attendance.punchInAt,
    punchOutAt: attendance.punchOutAt,
    workedMinutes: workedMinutesBetween(attendance.punchInAt, attendance.punchOutAt),
  };
}

export async function getTodayAttendance({ employeeId }) {
  if (!isObjectIdOrHexString(employeeId)) throw new AppError('Invalid employee ID', 400);

  const now = new Date();
  const date = getTodayIST(now);
  const [employee, attendance] = await Promise.all([
    Employee.exists({ _id: employeeId }),
    Attendance.findOne({ employeeId, date }).select(attendanceTimeFields).lean(),
  ]);
  if (!employee) throw new AppError('Employee not found', 404);
  if (!attendance) {
    return { date, status: 'not_punched_in', punchInAt: null, punchOutAt: null, workedMinutes: 0 };
  }

  const { punchInAt, punchOutAt = null } = attendance;
  return {
    date,
    status: punchOutAt ? 'completed' : 'punched_in',
    punchInAt,
    punchOutAt,
    ...attendanceDuration(attendance, now),
  };
}

function calendarMonth(date) {
  const from = `${date.slice(0, 7)}-01`;
  const last = new Date(`${from}T00:00:00.000Z`);
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  return { from, to: last.toISOString().slice(0, 10) };
}

export async function listAttendanceHistory(employeeId, { from, to }) {
  const now = new Date();
  const today = getTodayIST(now);
  const range = from ? { from, to } : calendarMonth(today);
  const summaryFrom = getTodayIST(new Date(now.getTime() - 29 * 86_400_000));
  const filter = { employeeId, date: { $gte: range.from, $lte: range.to } };
  const [records, recent] = await Promise.all([
    Attendance.find(filter).select(`date ${attendanceTimeFields}`).sort({ date: -1 }).lean(),
    Attendance.find({ employeeId, date: { $gte: summaryFrom, $lte: today } })
      .select(attendanceTimeFields).lean(),
  ]);

  const data = records.map(({ _id, date, punchInAt, punchOutAt = null, punchOutSource }) => ({
    _id, date, punchInAt, punchOutAt,
    status: punchOutAt ? 'completed' : 'punched_in',
    ...attendanceDuration({ punchInAt, punchOutAt, punchOutSource }),
  }));
  const halfDays = recent.filter(({ punchOutSource }) => punchOutSource === 'automatic').length;
  const completed = recent.filter(({ punchOutAt, punchOutSource }) => punchOutAt && punchOutSource !== 'automatic');
  const totalWorkedMinutes = completed.reduce(
    (sum, { punchInAt, punchOutAt }) => sum + workedMinutesBetween(punchInAt, punchOutAt), 0,
  );

  return {
    data,
    range,
    summary: {
      from: summaryFrom,
      to: today,
      presentDays: recent.length,
      averageHoursPerDay: completed.length ? totalWorkedMinutes / completed.length / 60 : 0,
      halfDays,
      workFromHomeDays: null,
    },
  };
}

export async function listAdminEmployeeAttendance(employeeId, query) {
  if (!isObjectIdOrHexString(employeeId)) throw new AppError('Invalid employee ID', 400);

  const employee = await Employee.findOne({ _id: employeeId, role: 'employee' }).select('fullName').lean();
  if (!employee) throw new AppError('Employee not found', 404);

  const history = await listAttendanceHistory(employeeId, query);
  return { employee, ...history };
}

function getCorrectedTimes(attendance, { punchInAt, punchOutAt }, now = new Date()) {
  for (const time of [punchInAt, punchOutAt]) {
    if (time && (time > now || getTodayIST(time) !== attendance.date)) {
      throw new AppError('Corrected times must be on the attendance date and cannot be in the future', 400);
    }
  }
  const proposedIn = punchInAt ?? attendance.punchInAt;
  const proposedOut = punchOutAt ?? attendance.punchOutAt;
  if (proposedOut && proposedOut < proposedIn) {
    throw new AppError('Punch Out cannot be before Punch In', 400);
  }
  if (proposedIn.getTime() === attendance.punchInAt.getTime()
    && proposedOut?.getTime() === attendance.punchOutAt?.getTime()) {
    throw new AppError('Provide at least one different punch time', 400);
  }
  return { punchInAt: proposedIn, punchOutAt: proposedOut ?? null };
}

export async function submitAttendanceCorrection(employeeId, attendanceId, input) {
  const attendance = await Attendance.findOne({ _id: attendanceId, employeeId })
    .select('date punchInAt punchOutAt').lean();
  if (!attendance) throw new AppError('Attendance record not found', 404);

  getCorrectedTimes(attendance, input);
  const { punchInAt, punchOutAt, reason } = input;
  await AttendanceCorrection.init();
  try {
    const request = await AttendanceCorrection.create({
      attendanceId, employeeId, date: attendance.date, reason,
      originalPunchInAt: attendance.punchInAt, originalPunchOutAt: attendance.punchOutAt,
      punchInAt, punchOutAt,
    });
    return {
      _id: request._id,
      attendanceId: request.attendanceId,
      date: request.date,
      status: request.status,
      punchInAt: request.punchInAt,
      punchOutAt: request.punchOutAt,
      reason: request.reason,
      createdAt: request.createdAt,
    };
  } catch (error) {
    if (error.code === 11000 && error.keyPattern?.attendanceId) {
      throw new AppError('A correction request for this attendance record is already pending', 409);
    }
    throw error;
  }
}

export function listMyCorrections(employeeId, { status }) {
  const filter = { employeeId };
  if (status) filter.status = status;
  return listCorrections(filter);
}

export function listAdminCorrections({ status = 'pending' }) {
  return listCorrections({ status }, true);
}

async function listCorrections(filter, includeEmployee = false) {
  const fields = 'attendanceId date originalPunchInAt originalPunchOutAt punchInAt punchOutAt reason status createdAt decidedAt remark';
  const query = AttendanceCorrection.find(filter).select(includeEmployee ? `${fields} employeeId` : fields)
    .sort({ createdAt: -1, _id: -1 });
  if (includeEmployee) query.populate([{ path: 'employeeId', select: 'fullName' }]);
  const data = await query.lean();
  return {
    data: includeEmployee ? data.map(({ employeeId, ...correction }) => ({ ...correction, employee: employeeId })) : data,
  };
}

async function recordCorrectionDecision(id, updates, session) {
  const correction = await AttendanceCorrection.findOneAndUpdate(
    { _id: id, status: 'pending' },
    { $set: updates },
    { returnDocument: 'after', runValidators: true, session },
  ).lean();
  if (correction) return correction;

  const existing = await AttendanceCorrection.exists({ _id: id }).session(session);
  if (!existing) throw new AppError('Attendance correction request not found', 404);
  throw new AppError('Attendance correction request has already been decided', 409);
}

function correctionDecisionResponse({ _id, attendanceId, status, decidedBy, decidedAt, remark }) {
  return { _id, attendanceId, status, decidedBy, decidedAt, remark };
}

export async function decideAttendanceCorrection(adminId, id, { decision, remark }) {
  const updates = {
    status: decision === 'approve' ? 'approved' : 'rejected',
    decidedBy: adminId,
    decidedAt: new Date(),
    remark: remark ?? null,
  };
  if (decision === 'reject') {
    return correctionDecisionResponse(await recordCorrectionDecision(id, updates, null));
  }

  try {
    return await mongoose.connection.transaction(async (session) => {
      const correction = await recordCorrectionDecision(id, updates, session);
      const punchInAt = correction.punchInAt ?? correction.originalPunchInAt;
      const punchOutAt = correction.punchOutAt ?? correction.originalPunchOutAt;
      // A scheduled punch-out can follow submission. A newer manual punch still conflicts.
      const originalOut = correction.originalPunchOutAt;
      const outFilter = originalOut ? { punchOutAt: originalOut }
        : { $or: [{ punchOutAt: null }, { punchOutSource: 'automatic' }] };
      const attendance = await Attendance.findOneAndUpdate({
        _id: correction.attendanceId,
        employeeId: correction.employeeId,
        date: correction.date,
        punchInAt: correction.originalPunchInAt,
        ...outFilter,
      }, correctionTimeUpdate({ punchInAt, punchOutAt }, originalOut), {
        session, runValidators: true, returnDocument: 'after',
      }).select(attendanceTimeFields).lean();
      if (!attendance) throw new AppError('Attendance changed since this correction was submitted', 409);

      return {
        ...correctionDecisionResponse(correction),
        attendance: { punchInAt: attendance.punchInAt, punchOutAt: attendance.punchOutAt, ...attendanceDuration(attendance) },
      };
    });
  } catch (error) {
    if (error.code === 20 && /transaction/i.test(error.message)) {
      throw new AppError('Attendance correction approval requires a MongoDB replica set', 503);
    }
    throw error;
  }
}

export async function applyDirectAttendanceCorrection(adminId, attendanceId, input) {
  const attendance = await Attendance.findById(attendanceId).select(`date ${attendanceTimeFields}`).lean();
  if (!attendance) throw new AppError('Attendance record not found', 404);

  const correctedAt = new Date();
  const { punchInAt, punchOutAt } = getCorrectedTimes(attendance, input, correctedAt);
  const previousPunchInAt = attendance.punchInAt;
  const previousPunchOutAt = attendance.punchOutAt ?? null;
  const { reason } = input;

  // Compare the old times and write the update and its audit entry atomically.
  const update = correctionTimeUpdate({ punchInAt, punchOutAt }, previousPunchOutAt);
  const result = await Attendance.updateOne({
    _id: attendanceId,
    date: attendance.date,
    punchInAt: previousPunchInAt,
    punchOutAt: previousPunchOutAt,
  }, {
    ...update,
    $push: { directCorrections: {
      previousPunchInAt, previousPunchOutAt, punchInAt, punchOutAt, reason, correctedBy: adminId, correctedAt,
    } },
  }, { runValidators: true });
  if (!result.matchedCount) throw new AppError('Attendance changed during this correction. Refresh and try again', 409);

  return {
    _id: attendance._id,
    date: attendance.date,
    status: punchOutAt ? 'completed' : 'punched_in',
    punchInAt,
    punchOutAt,
    ...attendanceDuration({ punchInAt, punchOutAt, punchOutSource: update.$unset ? undefined : attendance.punchOutSource }),
    correction: { previousPunchInAt, previousPunchOutAt, reason, correctedBy: adminId, correctedAt },
  };
}
