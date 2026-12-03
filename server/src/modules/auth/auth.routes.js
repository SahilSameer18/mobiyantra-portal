import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { AppError } from '../../utils/AppError.js';
import { authenticate, noStore, requireTrustedOrigin } from '../../middlewares/authenticate.js';
import { forgotPassword, getCurrentAccount, login, logout, refresh, resetPassword, signup } from './auth.controller.js';

export const authRouter = Router();

authRouter.use(noStore);

function authLimiter(limit, skipSuccessfulRequests = false) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skipSuccessfulRequests,
    handler: (req, res, next) => next(new AppError('Too many attempts. Try again later.', 429)),
  });
}

authRouter.post('/signup', requireTrustedOrigin, authLimiter(20), signup);
authRouter.post('/login', requireTrustedOrigin, authLimiter(20, true), login);
authRouter.post('/refresh', requireTrustedOrigin, authLimiter(60, true), refresh);
authRouter.get('/me', authenticate, getCurrentAccount);
authRouter.post('/logout', requireTrustedOrigin, logout);
authRouter.post('/forgot-password', requireTrustedOrigin, authLimiter(10), forgotPassword);
authRouter.post('/reset-password', requireTrustedOrigin, authLimiter(20), resetPassword);
