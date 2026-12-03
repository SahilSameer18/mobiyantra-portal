import { Router } from 'express';
import { authenticate, noStore, requireAdmin, requireTrustedOrigin } from '../../middlewares/authenticate.js';
import { decideRegistration, getRegistrations } from './employee.controller.js';

export const employeeRouter = Router();

employeeRouter.use(noStore);

// Both review routes need an active Admin session. The write also checks the browser origin.
employeeRouter.get('/registrations', authenticate, requireAdmin, getRegistrations);
employeeRouter.patch('/:id/approval', requireTrustedOrigin, authenticate, requireAdmin, decideRegistration);
