import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { env } from './config/env.js';
import { errorHandler, notFound } from './middlewares/errorHandler.js';
import { attendanceRouter } from './modules/attendance/attendance.routes.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { employeeRouter } from './modules/employees/employee.routes.js';
import { organizationsRouter } from './modules/organizations/organizations.routes.js';
import { authenticate, noStore, requireTrustedOrigin } from './middlewares/authenticate.js';
import { leaveRouter } from './modules/leave/leave.routes.js';
import { holidayRouter } from './modules/holidays/holiday.routes.js';
import { assetRouter } from './modules/assets/asset.routes.js';
import { payslipRouter } from './modules/payslips/payslip.routes.js';
import { reportRouter } from './modules/reports/report.routes.js';
import { calendarRouter } from './modules/calendar/calendar.routes.js';
import { dashboardRouter } from './modules/dashboard/dashboard.routes.js';

const app = express();
const apiRouter = express.Router();

// Apply shared middleware before routes so every endpoint gets the same behavior.
app.use(helmet());
app.use(cors({
  origin: env.CLIENT_ORIGIN,
  credentials: true,
}));
app.use(express.json());
app.use(cookieParser());

apiRouter.use('/auth', authRouter);
apiRouter.use('/employees', employeeRouter);
apiRouter.use('/organizations', organizationsRouter);
apiRouter.use('/attendance', attendanceRouter);

// Browser reads may omit Origin. Mutations use the same origin checks as Auth.
const requireTrustedMutationOrigin = (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  return requireTrustedOrigin(req, res, next);
};

// Authenticate before module context/ownership checks; never cache private responses.
apiRouter.use('/leave', noStore, authenticate, requireTrustedMutationOrigin, leaveRouter);
apiRouter.use('/holidays', noStore, authenticate, requireTrustedMutationOrigin, holidayRouter);
apiRouter.use('/assets', noStore, authenticate, requireTrustedMutationOrigin, assetRouter);
apiRouter.use('/payslips', noStore, authenticate, requireTrustedMutationOrigin, payslipRouter);
apiRouter.use('/reports', noStore, authenticate, reportRouter);
apiRouter.use('/calendar', noStore, authenticate, calendarRouter);
apiRouter.use('/dashboard', noStore, authenticate, dashboardRouter);

// A simple endpoint to check that the server is responding.
apiRouter.get('/health', (req, res) => {
  res.json({
    success: true,
    message: 'Server is running',
  });
});

app.use('/api', apiRouter);
app.use(notFound);
app.use(errorHandler);

export default app;
