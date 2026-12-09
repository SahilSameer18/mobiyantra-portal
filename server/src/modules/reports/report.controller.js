import { getLeaveReport, exportLeaveReport } from './report.service.js';

export const getMyReport = async (req, res) => {
  const result = await getLeaveReport({ actorId: req.user.id, employeeId: req.user.id, query: req.query });
  res.json({ success: true, message: 'Leave report retrieved', data: result.report, pagination: result.pagination });
};

export const getEmployeeReport = async (req, res) => {
  const result = await getLeaveReport({ actorId: req.user.id, employeeId: req.params.employeeId, query: req.query });
  res.json({ success: true, message: 'Leave report retrieved', data: result.report, pagination: result.pagination });
};

const sendCsv = (res, file) => {
  res.set({
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${file.filename}"`,
    'X-Content-Type-Options': 'nosniff',
  });
  res.send(file.buffer);
};

export const exportMyReport = async (req, res) => {
  const file = await exportLeaveReport({ actorId: req.user.id, employeeId: req.user.id, query: req.query });
  sendCsv(res, file);
};

export const exportEmployeeReport = async (req, res) => {
  const file = await exportLeaveReport({ actorId: req.user.id, employeeId: req.params.employeeId, query: req.query });
  sendCsv(res, file);
};
