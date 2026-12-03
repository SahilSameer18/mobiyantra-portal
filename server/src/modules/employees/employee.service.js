import { AppError } from '../../utils/AppError.js';
import { Employee } from './employee.model.js';

const pendingEmployee = { role: 'employee', status: 'pending' };

export async function listPendingRegistrations({ page, limit }) {
  const [data, total] = await Promise.all([
    Employee.find(pendingEmployee)
      .select('fullName email company department designation joinDate status createdAt')
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit).limit(limit).lean(),
    Employee.countDocuments(pendingEmployee),
  ]);

  return { data, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
}

export async function reviewRegistration(id, decision) {
  const status = decision === 'approve' ? 'active' : 'rejected';
  // Match pending in the update so two reviews cannot decide the same request.
  const employee = await Employee.findOneAndUpdate(
    { _id: id, ...pendingEmployee },
    { $set: { status } },
    { returnDocument: 'after', runValidators: true },
  ).select('fullName email status').lean();

  if (employee) return employee;
  if (await Employee.exists({ _id: id, role: 'employee' })) {
    throw new AppError('Registration is no longer pending', 409);
  }
  throw new AppError('Registration not found', 404);
}
