import { z } from 'zod';
import { AppError } from '../../utils/AppError.js';
import { listPendingRegistrations, reviewRegistration } from './employee.service.js';

const positiveInteger = z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(1));
const listQuery = z.strictObject({
  status: z.literal('pending').optional(),
  page: positiveInteger.refine((value) => value <= Math.floor(Number.MAX_SAFE_INTEGER / 100)).default(1),
  limit: positiveInteger.refine((value) => value <= 100, 'Use a limit of 100 or less').default(20),
});

const decisionRequest = z.strictObject({
  id: z.string().regex(/^[a-f\d]{24}$/i, 'Enter a valid employee ID'),
  body: z.strictObject({ decision: z.enum(['approve', 'reject']) }),
});

function validate(schema, input) {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  throw new AppError('Validation failed', 400, result.error.issues.map((issue) => ({
    field: issue.path.join('.') || 'request',
    message: issue.message,
  })));
}

// Validate request inputs here and leave status transitions to the service.
export async function getRegistrations(req, res) {
  const result = await listPendingRegistrations(validate(listQuery, req.query));
  res.json({ success: true, message: 'Pending registrations retrieved', ...result });
}

export async function decideRegistration(req, res) {
  const { id, body: { decision } } = validate(decisionRequest, { id: req.params.id, body: req.body });
  const data = await reviewRegistration(id, decision);
  res.json({
    success: true,
    message: decision === 'approve' ? 'Registration approved' : 'Registration rejected',
    data,
  });
}
