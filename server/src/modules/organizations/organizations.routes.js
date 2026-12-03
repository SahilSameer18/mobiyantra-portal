import { Router } from 'express';
import { getOptions } from './organizations.controller.js';
import { Company, Department, Designation } from './organizations.model.js';

export const organizationsRouter = Router();

organizationsRouter.get('/companies', getOptions(Company));
organizationsRouter.get('/departments', getOptions(Department));
organizationsRouter.get('/designations', getOptions(Designation));
