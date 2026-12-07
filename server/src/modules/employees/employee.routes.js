import { Router } from 'express';
import { authenticate, noStore, requireAdmin, requireTrustedOrigin } from '../../middlewares/authenticate.js';
import { AppError } from '../../utils/AppError.js';
import { decideRegistration, getMyProfile, getRegistrations, updateMyProfile } from './employee.controller.js';

export const employeeRouter = Router();

employeeRouter.use(noStore);

function requireEmployee(req, res, next) {
  if (req.user.role !== 'employee') throw new AppError('Employee access required', 403);
  next();
}

employeeRouter.get('/me', authenticate, requireEmployee, getMyProfile);
employeeRouter.patch('/me', requireTrustedOrigin, authenticate, requireEmployee, updateMyProfile);

// Both review routes need an active Admin session. The write also checks the browser origin.
employeeRouter.get('/registrations', authenticate, requireAdmin, getRegistrations);
employeeRouter.patch('/:id/approval', requireTrustedOrigin, authenticate, requireAdmin, decideRegistration);
