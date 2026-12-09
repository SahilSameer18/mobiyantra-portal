import { Router } from 'express';
import { requireAdmin } from '../../middlewares/authenticate.js';
import { AppError } from '../../utils/AppError.js';
import { getMyReport, getEmployeeReport } from './report.controller.js';

export const reportRouter = Router();

// app.js authenticates first; this guard checks the employee-only report role.
const requireEmployee = (req, res, next) => {
  if (req.user.role !== 'employee') throw new AppError('Employee report access is not allowed', 403);
  next();
};

// GET /api/reports/leave/me: active employees read only their own paginated report.
reportRouter.get('/leave/me', requireEmployee, getMyReport);

// GET /api/reports/leave/employees/:employeeId: active Admin reads one employee's report.
reportRouter.get('/leave/employees/:employeeId', requireAdmin, getEmployeeReport);
