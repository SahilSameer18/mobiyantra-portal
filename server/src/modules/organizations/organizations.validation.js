import { isObjectIdOrHexString } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../utils/AppError.js';
import { Department } from './organizations.model.js';

const lookupInput = z.strictObject({
  name: z.string().trim().min(1, 'Enter a name'),
  isActive: z.boolean().optional(),
});

const departmentInput = lookupInput.extend({
  workingDays: z.array(z.int().min(1).max(7)).min(1)
    .refine((days) => new Set(days).size === days.length, 'Weekdays must be unique').optional(),
});

const lookupUpdate = lookupInput.partial().refine((input) => Object.keys(input).length > 0, 'Enter a field to update');
const departmentUpdate = departmentInput.partial().refine((input) => Object.keys(input).length > 0, 'Enter a field to update');

function validate(schema, body) {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  throw new AppError('Validation failed', 400, result.error.issues.map((issue) => ({
    field: issue.path.join('.') || 'body',
    message: issue.message,
  })));
}

export function validateOptionCreate(model, body) {
  return validate(model === Department ? departmentInput : lookupInput, body);
}

export function validateOptionId(id) {
  if (!isObjectIdOrHexString(id)) {
    throw new AppError('Validation failed', 400, [{ field: 'id', message: 'Enter a valid organization ID' }]);
  }
  return id;
}

export function validateOptionUpdate(model, id, body) {
  validateOptionId(id);
  return validate(model === Department ? departmentUpdate : lookupUpdate, body);
}
