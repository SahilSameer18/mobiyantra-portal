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
