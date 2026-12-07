import { Router } from 'express';
import { authenticate, noStore, requireAdmin, requireTrustedOrigin } from '../../middlewares/authenticate.js';
import {
  createOrganizationOption, deleteOrganizationOption, getOptions, updateOrganizationOption,
} from './organizations.controller.js';
import { Company, Department, Designation } from './organizations.model.js';

export const organizationsRouter = Router();

const organizationRoutes = [
  ['/companies', Company],
  ['/departments', Department],
  ['/designations', Designation],
];
const adminMutation = [noStore, requireTrustedOrigin, authenticate, requireAdmin];

for (const [path, model] of organizationRoutes) {
  organizationsRouter.get(path, getOptions(model));
  organizationsRouter.post(path, adminMutation, createOrganizationOption(model));
  organizationsRouter.patch(`${path}/:id`, adminMutation, updateOrganizationOption(model));
  organizationsRouter.delete(`${path}/:id`, adminMutation, deleteOrganizationOption(model));
}
