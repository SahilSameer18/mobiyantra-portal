import { parseReportQuery } from './report.validation.js';
import { calculateReportStatistics } from './report.calculations.js';
import { getLeaveReportSource } from '../leave/leave.service.js';

// Internal foundation only. Phase 2 will expose safe page responses; Phase 3 maps
// this same full, bounded result into CSV instead of exporting just a visible page.
export const buildLeaveReport = async ({ actorId, employeeId, query = {} }, { now = new Date() } = {}) => {
  const { page, limit, ...filters } = parseReportQuery(query, { now });
  const source = await getLeaveReportSource({ actorId, employeeId, filters }, { now });
  const statistics = calculateReportStatistics({ rows: source.rows, ...filters });
  return {
    employee: source.employee,
    period: { from: filters.from, to: filters.to, timezone: 'Asia/Kolkata' },
    filters: { type: filters.type ?? null, status: filters.status ?? null },
    generatedAt: now.toISOString(),
    ...statistics,
    currentBalance: source.currentBalance,
    rows: source.rows,
    pagination: { page, limit, total: source.rows.length, totalPages: Math.ceil(source.rows.length / limit) },
    availability: {
      isEmpty: source.rows.length === 0,
      hasApprovedDays: statistics.charts.leaveTypeUsage.totalDays > 0,
      canExport: source.rows.length > 0,
      emptyReason: source.rows.length ? null : 'no_matching_requests',
    },
  };
};
