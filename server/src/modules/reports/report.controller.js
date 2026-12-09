import { getLeaveReport } from './report.service.js';

export const getMyReport = async (req, res) => {
  const result = await getLeaveReport({ actorId: req.user.id, employeeId: req.user.id, query: req.query });
  res.json({ success: true, message: 'Leave report retrieved', data: result.report, pagination: result.pagination });
};

export const getEmployeeReport = async (req, res) => {
  const result = await getLeaveReport({ actorId: req.user.id, employeeId: req.params.employeeId, query: req.query });
  res.json({ success: true, message: 'Leave report retrieved', data: result.report, pagination: result.pagination });
};
