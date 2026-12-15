import { Router } from 'express';
import { AppError } from '../../utils/AppError.js';
import { readDashboard, readDashboardWeek } from './dashboard.controller.js';

export const dashboardRouter = Router();
dashboardRouter.use((req, res, next) => {
  if (req.user.role !== 'employee') throw new AppError('Employee Dashboard access required', 403);
  next();
});

// GET /api/dashboard/me: active employees read their own personal overview.
dashboardRouter.get('/me', readDashboard);

// GET /api/dashboard/me/week: active employees browse their own Monday-Sunday plan.
dashboardRouter.get('/me/week', readDashboardWeek);
