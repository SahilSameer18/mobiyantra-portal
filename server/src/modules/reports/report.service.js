import { parseReportQuery, parseReportExportQuery } from './report.validation.js';
import { createReportCsv } from './report.csv.js';
import { AppError } from '../../utils/AppError.js';
import { calculateReportStatistics } from './report.calculations.js';
import { getLeaveReportSource } from '../leave/leave.service.js';

// Full internal foundation; CSV will use all bounded rows rather than a visible page.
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

// Explicit public mapping prevents the full internal dataset from escaping in JSON.
export const getLeaveReport = async input => {
  const result = await buildLeaveReport(input);
  const { page, limit } = result.pagination;
  const offset = (page - 1) * limit;
  return {
    report: {
      employee: result.employee,
      period: result.period,
      filters: result.filters,
      generatedAt: result.generatedAt,
      summary: result.summary,
      charts: result.charts,
      currentBalance: result.currentBalance,
      requests: result.rows.slice(offset, offset + limit).map(row => ({
        _id: row._id, type: row.type, status: row.status,
        startDate: row.startDate, endDate: row.endDate,
        requestWorkingDays: row.requestWorkingDays,
        approvedWorkingDaysInPeriod: row.approvedWorkingDaysInPeriod,
        appliedAt: row.appliedAt,
      })),
      availability: result.availability,
    },
    pagination: result.pagination,
  };
};

export const exportLeaveReport = async ({ actorId, employeeId, query = {} }) => {
  const filters = parseReportExportQuery(query);
  const report = await buildLeaveReport({ actorId, employeeId, query: filters });
  if (!report.availability.canExport) throw new AppError('No requests match these report filters', 409);
  return {
    buffer: createReportCsv(report),
    filename: `leave-report_${report.period.from}_to_${report.period.to}.csv`,
  };
};
