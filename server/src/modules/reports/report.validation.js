import { z } from 'zod';
import { AppError } from '../../utils/AppError.js';
import { getTodayIST } from '../../utils/dates.js';
import { parseLeaveReportScope } from '../leave/leave.validation.js';

const querySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  type: z.enum(['paid', 'permission']).optional(),
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(),
  page: z.string().regex(/^[1-9]\d*$/).transform(Number).optional(),
  limit: z.string().regex(/^[1-9]\d*$/).transform(Number).optional(),
}).strict();

// Downloads always use the full match; pagination is deliberately not accepted.
export const parseReportExportQuery = (input = {}) => {
  const result = querySchema.omit({ page: true, limit: true }).safeParse(input);
  if (!result.success) throw new AppError('Invalid export filters; omit pagination fields', 400);
  return result.data;
};

export const parseReportQuery = (input = {}, { now = new Date() } = {}) => {
  const parsed = querySchema.safeParse(input);
  if (!parsed.success) throw new AppError('Invalid report filters', 400);
  const { from, to, type, status, page = 1, limit = 20 } = parsed.data;
  if ((from === undefined) !== (to === undefined)) {
    throw new AppError('Provide both report start and end dates', 400);
  }
  if (!Number.isSafeInteger(page) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || !Number.isSafeInteger((page - 1) * limit)) {
    throw new AppError('Invalid report page or page size', 400);
  }
  const year = getTodayIST(now).slice(0, 4);
  return { ...parseLeaveReportScope({
    from: from ?? `${year}-01-01`, to: to ?? `${year}-12-31`,
    ...(type ? { type } : {}), ...(status ? { status } : {}),
  }), page, limit };
};
