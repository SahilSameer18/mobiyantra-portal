import { Router } from 'express';
import { authenticate, noStore, requireAdmin, requireTrustedOrigin } from '../../middlewares/authenticate.js';
import { createSingleFileUpload } from '../../middlewares/upload.js';
import { AppError } from '../../utils/AppError.js';
import {
  decideRegistration, deleteMyProfilePhoto, getEmployeeDirectory, getEmployeePhoto, getMyProfile,
  getRegistrations, patchEmployeeEmployment, putMyProfilePhoto, updateMyProfile,
} from './employee.controller.js';

export const employeeRouter = Router();

employeeRouter.use(noStore);

function requireEmployee(req, res, next) {
  if (req.user.role !== 'employee') throw new AppError('Employee access required', 403);
  next();
}

employeeRouter.get('/me', authenticate, requireEmployee, getMyProfile);
employeeRouter.patch('/me', requireTrustedOrigin, authenticate, requireEmployee, updateMyProfile);

// GET /api/employees lists active employees in the caller's permitted directory.
employeeRouter.get('/', authenticate, getEmployeeDirectory);

// GET /api/employees/:id/photo lets any actively signed-in account view the picture.
employeeRouter.get('/:id/photo', authenticate, getEmployeePhoto);

// PUT /api/employees/me/photo uploads or replaces the active employee's own picture.
employeeRouter.put('/me/photo', requireTrustedOrigin, authenticate, requireEmployee, createSingleFileUpload('profilePhoto'), putMyProfilePhoto);

// DELETE /api/employees/me/photo removes the active employee's own picture.
employeeRouter.delete('/me/photo', requireTrustedOrigin, authenticate, requireEmployee, deleteMyProfilePhoto);

// Both review routes need an active Admin session. The write also checks the browser origin.
employeeRouter.get('/registrations', authenticate, requireAdmin, getRegistrations);
employeeRouter.patch('/:id/approval', requireTrustedOrigin, authenticate, requireAdmin, decideRegistration);

// PATCH /api/employees/:id/employment lets Admins update approved employees' employment fields.
employeeRouter.patch('/:id/employment', requireTrustedOrigin, authenticate, requireAdmin, patchEmployeeEmployment);
