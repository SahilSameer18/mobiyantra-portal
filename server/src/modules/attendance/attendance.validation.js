import { z } from 'zod';
import { AppError } from '../../utils/AppError.js';
import { attendanceCorrectionStatuses } from './attendance-correction.model.js';

const punchInBody = z.strictObject({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracy: z.number().nonnegative(),
});

const historyQuery = z.strictObject({
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
}).refine(({ from, to }) => Boolean(from) === Boolean(to), {
  path: ['from'], message: 'Provide both from and to dates',
}).refine(({ from, to }) => !from || !to || from <= to, {
  path: ['to'], message: 'End date must be on or after start date',
});

const correctionsQuery = z.strictObject({
  status: z.enum(attendanceCorrectionStatuses).optional(),
});

const correctionTimestamp = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
const correctionId = z.string().regex(/^[a-f\d]{24}$/i, 'Enter a valid correction ID');

const correctionBody = z.strictObject({
  punchInAt: correctionTimestamp.optional(),
  punchOutAt: correctionTimestamp.optional(),
  reason: z.string().trim().min(1, 'Enter a reason for the correction').max(500),
}).refine(({ punchInAt, punchOutAt }) => punchInAt || punchOutAt, {
  path: ['punchInAt'], message: 'Provide a corrected Punch In or Punch Out time',
});

const correctionRequest = z.strictObject({
  attendanceId: z.string().regex(/^[a-f\d]{24}$/i, 'Enter a valid attendance ID'),
  body: correctionBody,
});

const correctionDecision = z.strictObject({
  correctionId,
  body: z.strictObject({
    decision: z.enum(['approve', 'reject']),
    remark: z.string().trim().min(1).max(500).optional(),
  }),
});

function validate(schema, input, field) {
  const result = schema.safeParse(input);
  if (result.success) return result.data;

  throw new AppError('Validation failed', 400, result.error.issues.map((issue) => ({
    field: issue.path.join('.') || field,
    message: issue.message,
  })));
}

export function validatePunchIn(body) {
  return validate(punchInBody, body, 'body');
}

export function validateAttendanceHistory(query) {
  return validate(historyQuery, query, 'query');
}

export function validateCorrectionRequest(attendanceId, body) {
  return validate(correctionRequest, { attendanceId, body }, 'request');
}

export function validateCorrectionList(query) {
  return validate(correctionsQuery, query, 'query');
}

export function validateCorrectionDecision(id, body) {
  return validate(correctionDecision, { correctionId: id, body }, 'request');
}
