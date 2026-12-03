import { AppError } from '../../src/utils/AppError.js';

// Route fixtures bypass real login, but still model the authentication boundary.
// Set fictional configuration before importing routes that use shared middleware.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/hrms_test';
process.env.CLIENT_ORIGIN = 'http://localhost:5173';
process.env.JWT_SECRET = 'a'.repeat(64);

export const withTestActor = (getActor) => (req, res, next) => {
  const actor = getActor();
  if (!actor?.id) return next(new AppError('Authentication required', 401));
  req.user = actor;
  next();
};
