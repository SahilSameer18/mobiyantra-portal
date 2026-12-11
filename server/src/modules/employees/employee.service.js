import mongoose from 'mongoose';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/AppError.js';
import { openPrivateFile } from '../../utils/fileStorage.js';
import { Attendance } from '../attendance/attendance.model.js';
import { Leave } from '../leave/leave.model.js';
import { Designation } from '../organizations/organizations.model.js';
import { withActiveOrganizationOptions } from '../organizations/organizations.service.js';
import { FileOperation } from '../storage/file-operation.model.js';
import {
  abandonFileUpload, confirmFileAttached, processFileCleanup, scheduleFileCleanup, startFileUpload,
} from '../storage/file-operation.service.js';
import { Employee } from './employee.model.js';
import { validateCalendarViewerId } from './employee.validation.js';

const pendingEmployee = { role: 'employee', status: 'pending' };
const ownProfileFields = 'fullName email phone dateOfBirth gender joinDate company department designation role status profilePhoto';
const organizationLabels = ['company', 'department', 'designation'].map((path) => ({ path, select: 'name' }));
const employmentFields = 'company department designation joinDate status';
const directoryFields = 'fullName company department designation profilePhoto';
const ownActiveProfile = (id) => ({ _id: id, role: 'employee', status: 'active' });
const photoKeyPrefix = `cld:v1:${env.NODE_ENV}:profilePhoto:`;
const photoConflict = () => new AppError('Profile picture changed. Refresh and try again.', 409);

function isProfilePhotoKey(key) {
  return typeof key === 'string' && key.startsWith(photoKeyPrefix);
}

function profilePhotoUrl(id, photo) {
  return isProfilePhotoKey(photo?.storageKey) ? `/api/employees/${id}/photo` : null;
}

async function readProfile(query) {
  const profile = await query.select(ownProfileFields).populate(organizationLabels).lean();
  if (!profile) throw new AppError('Employee profile not found', 404);
  const { profilePhoto, ...fields } = profile;

  return {
    ...fields,
    joinDate: profile.joinDate ?? null,
    workMode: 'office',
    profilePhoto: profilePhotoUrl(profile._id, profilePhoto),
  };
}

export function getOwnProfile(id) {
  return readProfile(Employee.findOne(ownActiveProfile(id)));
}

export async function listEmployeeDirectory({ id, role }, { search, department, page, limit }) {
  const filter = { role: 'employee', status: 'active' };
  if (role !== 'admin') {
    const viewer = await Employee.findOne(ownActiveProfile(id)).select('company').lean();
    if (!viewer?.company) throw new AppError('Employee directory access is not available', 403);
    filter.company = viewer.company;
  }
  if (department) filter.department = department;
  if (search) {
    const literal = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const designations = await Designation.distinct('_id', { name: literal });
    filter.$or = [{ fullName: literal }, { designation: { $in: designations } }];
  }

  const [employees, total] = await Promise.all([
    Employee.find(filter).select(directoryFields).sort({ fullName: 1, _id: 1 }).skip((page - 1) * limit)
      .limit(limit).populate(organizationLabels).lean(),
    Employee.countDocuments(filter),
  ]);
  const data = employees.map(({ _id, fullName, company, department, designation, profilePhoto }) => ({
    _id, fullName, company, department, designation, profilePhoto: profilePhotoUrl(_id, profilePhoto),
  }));
  return { data, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}

async function protectEmploymentHistory(id, { department, joinDate }, session) {
  if (!department && !joinDate) return;

  const hasLeave = await Leave.exists({ employeeId: id, status: { $in: ['pending', 'approved'] } }).session(session);
  if (hasLeave) throw new AppError('Employment change needs review because the employee has pending or approved leave', 409);

  const attendanceFilter = department ? { employeeId: id } : { employeeId: id, date: { $lt: joinDate } };
  if (await Attendance.exists(attendanceFilter).session(session)) {
    throw new AppError('Employment change conflicts with existing attendance records', 409);
  }
}

function employmentResponse({ _id, company, department, designation, joinDate, status }) {
  return { _id, company: company ?? null, department: department ?? null, designation: designation ?? null, joinDate: joinDate ?? null, status };
}

export async function updateEmployeeEmployment(id, input) {
  const filter = { _id: id, role: 'employee' };
  const current = await Employee.findOne(filter).select(employmentFields).lean();
  if (!current) throw new AppError('Employee not found', 404);
  if (!['active', 'disabled'].includes(current.status)) {
    throw new AppError('Employment details can only be updated after registration approval', 409);
  }

  const changes = Object.fromEntries(Object.entries(input).filter(([key, value]) => String(current[key]) !== value));
  if (!Object.keys(changes).length) return employmentResponse(current);
  const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, current[key] ?? null]));

  return withActiveOrganizationOptions(changes, () => mongoose.connection.transaction(async (session) => {
    // The write locks the same employee record as Leave submission/approval.
    const employee = await Employee.findOneAndUpdate(
      { ...filter, status: current.status, ...previous }, { $set: changes },
      { returnDocument: 'after', runValidators: true, session },
    ).select(employmentFields).lean();
    if (!employee) throw new AppError('Employment details changed. Refresh and try again.', 409);

    await protectEmploymentHistory(id, changes, session);
    return employmentResponse(employee);
  }));
}

export async function readEmployeePhoto(id, options) {
  const account = await Employee.findById(id).select('profilePhoto').lean();
  if (!account?.profilePhoto) throw new AppError('Profile picture not found', 404);

  const { storageKey, mimeType, sizeBytes } = account.profilePhoto;
  if (!isProfilePhotoKey(storageKey)) {
    throw new AppError('Profile picture metadata is invalid', 500);
  }
  return openPrivateFile({ storageKey, mimeType, sizeBytes }, options);
}

async function saveProfilePhoto(id, key, profilePhoto, session) {
  const update = await Employee.updateOne(
    { ...ownActiveProfile(id), 'profilePhoto.storageKey': key },
    { $set: { profilePhoto } },
    { session, runValidators: true },
  );
  if (update.matchedCount !== 1) throw photoConflict();
}

async function queueProfilePhotoCleanup(id, key, session) {
  const operation = await FileOperation.findOne({
    environment: env.NODE_ENV, module: 'employees', requestId: id, employeeId: id,
    'file.storageKey': key, state: 'attached',
  }).select('_id').session(session).lean();
  if (!operation) throw new AppError('Profile picture recovery record needs reconciliation', 409);
  await scheduleFileCleanup({ id: operation._id, actorId: id, session });
  return operation._id;
}

async function cleanupProfilePhoto(id) {
  if (!id) return;
  try { await processFileCleanup({ id }); } catch { console.warn('Profile picture cleanup deferred', { operationId: id }); }
}

export async function uploadOwnProfilePhoto(id, buffer, { signal } = {}) {
  const operation = await startFileUpload({ actorId: id, requestId: id, module: 'employees', buffer }, { signal });
  const previousKey = operation.expectedKeys[0] ?? null;
  let cleanupId;
  try {
    if (signal?.aborted) throw new AppError('File upload was cancelled', 400);
    cleanupId = await mongoose.connection.transaction(async (session) => {
      await saveProfilePhoto(id, previousKey, operation.file, session);
      await confirmFileAttached({ id: operation._id, actorId: id, session });
      return previousKey ? queueProfilePhotoCleanup(id, previousKey, session) : null;
    });
  } catch (error) {
    // A lost commit acknowledgement can leave the photo attached. The journal fences cleanup.
    try { await abandonFileUpload({ id: operation._id }); } catch {
      console.warn('Profile picture upload needs reconciliation', { operationId: operation._id });
    }
    throw error;
  }
  await cleanupProfilePhoto(cleanupId);
  return { profilePhoto: profilePhotoUrl(id, operation.file) };
}

export async function removeOwnProfilePhoto(id) {
  const profile = await Employee.findOne(ownActiveProfile(id)).select('profilePhoto').lean();
  if (!profile?.profilePhoto) throw new AppError('Profile picture not found', 404);
  const key = profile.profilePhoto.storageKey;
  if (!isProfilePhotoKey(key)) throw new AppError('Profile picture recovery record needs reconciliation', 409);

  const cleanupId = await mongoose.connection.transaction(async (session) => {
    await saveProfilePhoto(id, key, null, session);
    return queueProfilePhotoCleanup(id, key, session);
  });
  await cleanupProfilePhoto(cleanupId);
  return { profilePhoto: null };
}

export function updateOwnProfile(id, fields) {
  return readProfile(Employee.findOneAndUpdate(
    ownActiveProfile(id),
    { $set: fields },
    { returnDocument: 'after', runValidators: true },
  ));
}

export function listPendingRegistrations() {
  return Employee.find(pendingEmployee)
    .select('fullName email company department designation joinDate status createdAt')
    .sort({ createdAt: -1, _id: -1 }).lean();
}

export async function reviewRegistration(id, { decision, joinDate }) {
  const approved = decision === 'approve';
  const changes = approved ? { status: 'active', joinDate } : { status: 'rejected' };
  // Save the verified date with activation and allow only one decision on a pending account.
  const employee = await Employee.findOneAndUpdate(
    { _id: id, ...pendingEmployee },
    { $set: changes },
    { returnDocument: 'after', runValidators: true },
  ).select(approved ? 'fullName email status joinDate' : 'fullName email status').lean();

  if (employee) return employee;
  if (await Employee.exists({ _id: id, role: 'employee' })) {
    throw new AppError('Registration is no longer pending', 409);
  }
  throw new AppError('Registration not found', 404);
}

// Internal Calendar identity source; current account state governs disclosure,
// not historical employment membership or physical office attendance.
export async function listCalendarEmployees({ viewerId }, { session, maxEmployees } = {}) {
  validateCalendarViewerId(viewerId);
  const viewerQuery = Employee.findById(viewerId).select('role status');
  if (session) viewerQuery.session(session);
  const viewer = await viewerQuery.lean();
  if (!viewer) throw new AppError('Account not found', 404);
  if (viewer.status !== 'active' || !['employee', 'admin'].includes(viewer.role)) {
    throw new AppError('Calendar access is not allowed', 403);
  }
  const employeesQuery = Employee.find({
    role: 'employee',
    status: viewer.role === 'admin' ? { $in: ['active', 'disabled'] } : 'active',
  }).select('_id fullName');
  if (session) employeesQuery.session(session);
  if (maxEmployees) employeesQuery.limit(maxEmployees + 1);
  const employees = await employeesQuery.lean();
  if (maxEmployees && employees.length > maxEmployees) {
    throw new AppError('Calendar employee scope is too large', 413);
  }
  return employees.map(employee => {
    if (typeof employee.fullName !== 'string' || !employee.fullName.trim()) {
      throw new AppError('Calendar employee name needs reconciliation', 409);
    }
    return { _id: String(employee._id), fullName: employee.fullName };
  });
}
