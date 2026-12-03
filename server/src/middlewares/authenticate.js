import { env } from '../config/env.js';
import { activeSessionFilter, AuthSession, matchesPasswordVersion } from '../modules/auth/auth.model.js';
import { readSessionClaims, serializeAuthEmployee, sessionCookieName } from '../modules/auth/auth.session.js';
import { Employee } from '../modules/employees/employee.model.js';
import { AppError } from '../utils/AppError.js';

export async function authenticate(req, res, next) {
  const token = req.cookies?.[sessionCookieName];
  if (!token) throw new AppError('Authentication required', 401);

  const claims = readSessionClaims(token);
  if (!claims) throw new AppError('Invalid or expired session', 401);

  const session = await AuthSession.findOne(activeSessionFilter(claims)).select('passwordVersion').lean();
  if (!session) throw new AppError('Invalid or expired session', 401);

  const employee = await Employee.findById(claims.sub).select('fullName email role status +passwordVersion').lean();
  if (employee?.status !== 'active') throw new AppError('Account is not active', 403);
  if (!matchesPasswordVersion(session, employee)) {
    throw new AppError('Invalid or expired session', 401);
  }

  const { _id: id, ...account } = serializeAuthEmployee(employee);
  req.user = { id, ...account };
  next();
}

// Run after authenticate so only the account's current database role grants access.
export function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') throw new AppError('Admin access required', 403);
  next();
}

export function requireTrustedOrigin(req, res, next) {
  const origin = req.get('Origin');
  if ((origin && origin !== env.CLIENT_ORIGIN) || (!origin && req.get('Sec-Fetch-Site'))) {
    throw new AppError('Origin is not allowed', 403);
  }
  next();
}

export function noStore(req, res, next) {
  res.set('Cache-Control', 'no-store');
  next();
}
