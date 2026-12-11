import { z } from 'zod';
import { AppError } from '../../utils/AppError.js';
import { getTodayIST } from '../../utils/dates.js';

const listQuery = z.strictObject({
  status: z.literal('pending').optional(),
});

const objectIdPattern = /^[a-f\d]{24}$/i;
const employeeId = z.string().regex(objectIdPattern, 'Enter a valid employee ID');
const organizationId = z.string().regex(objectIdPattern, 'Select a valid organization option')
  .transform((id) => id.toLowerCase());
const queryInteger = z.string().regex(/^[1-9]\d*$/).transform(Number);

const directoryQuery = z.strictObject({
  search: z.string().trim().max(100).optional(),
  department: organizationId.optional(),
  page: queryInteger.pipe(z.int().max(Math.floor(Number.MAX_SAFE_INTEGER / 100))).default(1),
  limit: queryInteger.pipe(z.int().max(100)).default(20),
});

const employmentUpdate = z.strictObject({
  company: organizationId,
  department: organizationId,
  designation: organizationId,
  joinDate: z.iso.date().refine((date) => date <= getTodayIST(), 'Joining date cannot be in the future'),
}).partial().refine((body) => Object.keys(body).length > 0, 'Enter a field to update');
const decisionRequest = z.strictObject({
  id: employeeId,
  body: z.discriminatedUnion('decision', [
    z.strictObject({
      decision: z.literal('approve'),
      joinDate: z.iso.date('Enter a valid joining date in YYYY-MM-DD format'),
    }),
    z.strictObject({ decision: z.literal('reject') }),
  ]),
});

const profileUpdate = z.strictObject({
  fullName: z.string().trim().min(1, 'Enter your full name'),
  phone: z.string().trim().regex(/^\d{10}$/, 'Enter a 10-digit mobile number'),
  dateOfBirth: z.iso.date().refine((date) => date <= getTodayIST(), 'Date of birth cannot be in the future'),
  gender: z.enum(['male', 'female', 'other']),
}).partial().refine((body) => Object.keys(body).length > 0, 'Enter a field to update');

function validate(schema, input) {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  throw new AppError('Validation failed', 400, result.error.issues.map((issue) => ({
    field: issue.path.join('.') || 'request',
    message: issue.message,
  })));
}

export function validateRegistrationList(query) {
  return validate(listQuery, query);
}

export function validateRegistrationDecision(id, body) {
  return validate(decisionRequest, { id, body });
}

export function validateProfileUpdate(body) {
  return validate(profileUpdate, body);
}

export function validateCalendarViewerId(viewerId) {
  return validate(z.string().regex(objectIdPattern, 'Enter a valid viewer ID'), viewerId);
}

export function validateEmployeeId(id) {
  return validate(employeeId, id);
}

export function validateEmployeeDirectory(query) {
  return validate(directoryQuery, query);
}

export function validateEmploymentUpdate(body) {
  return validate(employmentUpdate, body);
}
