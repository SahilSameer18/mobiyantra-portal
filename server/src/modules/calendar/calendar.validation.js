import { z } from 'zod';
import { AppError } from '../../utils/AppError.js';
import { getTodayIST } from '../../utils/dates.js';
import { parseCalendarLeaveRange } from '../leave/leave.validation.js';

const rangeSchema = z.object({ from: z.string().optional(), to: z.string().optional() }).strict();

export const parseCalendarQuery = (input = {}, { now = new Date() } = {}) => {
  const parsed = rangeSchema.safeParse(input);
  if (!parsed.success) throw new AppError('Invalid Calendar date filters', 400);
  const { from, to } = parsed.data;
  if ((from === undefined) !== (to === undefined)) {
    throw new AppError('Provide both Calendar start and end dates', 400);
  }
  const today = getTodayIST(now);
  const first = today.slice(0, 7) + '-01';
  const last = new Date(Date.parse(first + 'T00:00:00.000Z'));
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  return parseCalendarLeaveRange({ from: from ?? first, to: to ?? last.toISOString().slice(0, 10) });
};

export const parseCalendarOverviewQuery = (input = {}) => {
  if (!z.object({}).strict().safeParse(input).success) {
    throw new AppError('Today and Upcoming do not accept date filters', 400);
  }
};
