import { Router } from 'express';
import { authenticate, noStore, requireAdmin, requireTrustedOrigin } from '../../middlewares/authenticate.js';
import { AppError } from '../../utils/AppError.js';
import {
  correctAttendanceDirectly, createCorrection, createPunchIn, createPunchOut, decideCorrection,
  getAdminCorrections, getEmployeeAttendanceHistory, getMyAttendanceHistory, getMyCorrections, getMyTodayAttendance,
} from './attendance.controller.js';

export const attendanceRouter = Router();

function requireEmployee(req, res, next) {
  if (req.user.role !== 'employee') throw new AppError('Employee access required', 403);
  next();
}

const employeeWriteAccess = [noStore, requireTrustedOrigin, authenticate, requireEmployee];
const adminWriteAccess = [noStore, requireTrustedOrigin, authenticate, requireAdmin];
attendanceRouter.post('/punch-in', employeeWriteAccess, createPunchIn);
attendanceRouter.post('/punch-out', employeeWriteAccess, createPunchOut);
attendanceRouter.get('/today', noStore, authenticate, requireEmployee, getMyTodayAttendance);
attendanceRouter.get('/me', noStore, authenticate, requireEmployee, getMyAttendanceHistory);
attendanceRouter.get('/employees/:employeeId', noStore, authenticate, requireAdmin, getEmployeeAttendanceHistory);
attendanceRouter.get('/corrections/me', noStore, authenticate, requireEmployee, getMyCorrections);
attendanceRouter.get('/corrections', noStore, authenticate, requireAdmin, getAdminCorrections);
attendanceRouter.patch('/corrections/:id/decision', adminWriteAccess, decideCorrection);
attendanceRouter.post('/:id/corrections', employeeWriteAccess, createCorrection);
attendanceRouter.patch('/:id', adminWriteAccess, correctAttendanceDirectly);
