import { AppError } from '../../utils/AppError.js';
import { Employee } from './employee.model.js';
import { validateCalendarViewerId } from './employee.validation.js';

const pendingEmployee = { role: 'employee', status: 'pending' };
const ownProfileFields = 'fullName email phone dateOfBirth gender joinDate company department designation role status';
const organizationLabels = ['company', 'department', 'designation'].map((path) => ({ path, select: 'name' }));

async function readProfile(query) {
  const profile = await query.select(ownProfileFields).populate(organizationLabels).lean();
  if (!profile) throw new AppError('Employee profile not found', 404);

  return {
    ...profile,
    joinDate: profile.joinDate ?? null,
    workMode: 'office',
    profilePhoto: null,
  };
}

export function getOwnProfile(id) {
  return readProfile(Employee.findOne({ _id: id, role: 'employee', status: 'active' }));
}

export function updateOwnProfile(id, fields) {
  return readProfile(Employee.findOneAndUpdate(
    { _id: id, role: 'employee', status: 'active' },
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
