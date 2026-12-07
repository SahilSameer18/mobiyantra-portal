import { z } from 'zod';
import { AppError } from '../../utils/AppError.js';
import { getTodayIST } from '../../utils/dates.js';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Select a valid option');
const email = z.string().trim().toLowerCase().pipe(z.email('Enter a valid email'));
const password = z.string().min(1, 'Enter a password').refine(
  (value) => Buffer.byteLength(value, 'utf8') <= 72,
  'Password must be at most 72 UTF-8 bytes',
);
const newPassword = password.refine((value) => [...value].length >= 8, 'Use at least 8 characters');
const confirmPassword = z.string().min(1, 'Confirm your password');
const passwordsMatch = ({ password, confirmPassword }) => password === confirmPassword;
const passwordMatch = { path: ['confirmPassword'], message: 'Passwords must match' };

const signupSchema = z.strictObject({
  fullName: z.string().trim().min(1, 'Enter your full name'),
  email,
  phone: z.string().trim().regex(/^\d{10}$/, 'Enter a 10-digit mobile number'),
  dateOfBirth: z.iso.date().refine(
    (date) => date <= getTodayIST(),
    'Date of birth cannot be in the future',
  ),
  gender: z.enum(['male', 'female', 'other']),
  joinDate: z.union([z.iso.date(), z.literal('').transform(() => null)]).nullish(),
  company: objectId,
  department: objectId,
  designation: objectId,
  role: z.literal('employee', 'Only the Employee role is available for signup').optional(),
  password: newPassword,
  confirmPassword,
}).refine(passwordsMatch, passwordMatch);

const loginSchema = z.strictObject({ email, password });
const forgotPasswordSchema = z.strictObject({ email });
const resetPasswordSchema = z.strictObject({
  token: z.string().regex(/^[a-f\d]{64}$/, 'Invalid reset token'),
  password: newPassword,
  confirmPassword,
}).refine(passwordsMatch, passwordMatch);

function validateBody(schema, body) {
  const result = schema.safeParse(body);
  if (result.success) return result.data;

  const errors = result.error.issues.flatMap((issue) => {
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map((field) => ({ field, message: 'Field is not allowed' }));
    }
    return [{ field: issue.path.join('.') || 'body', message: issue.message }];
  });

  throw new AppError('Validation failed', 400, errors);
}

export function validateSignup(body) {
  return validateBody(signupSchema, body);
}

export function validateLogin(body) {
  return validateBody(loginSchema, body);
}

export function validateForgotPassword(body) {
  return validateBody(forgotPasswordSchema, body);
}

export function validateResetPassword(body) {
  return validateBody(resetPasswordSchema, body);
}
