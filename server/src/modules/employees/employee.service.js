import { AppError } from '../../utils/AppError.js';
import { withActiveOrganizationOptions } from '../organizations/organizations.service.js';
import { Employee } from './employee.model.js';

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
  return withActiveOrganizationOptions(fields, () => readProfile(Employee.findOneAndUpdate(
    { _id: id, role: 'employee', status: 'active' },
    { $set: fields },
    { returnDocument: 'after', runValidators: true },
  )));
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
