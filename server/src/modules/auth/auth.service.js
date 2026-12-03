import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import { env } from '../../config/env.js';
import { syncLoginStatus } from './auth.login-status.js';
import { activeSessionFilter, AuthSession, matchesPasswordVersion } from './auth.model.js';
import {
  hashToken, issueSessionTokens, readRefreshClaims, readSessionClaims,
  serializeAuthEmployee, sessionLifetimeMs,
} from './auth.session.js';
import { Employee } from '../employees/employee.model.js';
import { Company, Department, Designation } from '../organizations/organizations.model.js';
import { AppError } from '../../utils/AppError.js';

const passwordHashRounds = 10;
const resetLifetimeMs = 15 * 60_000;
const resetCooldownMs = 60_000;
const organizationModels = { company: Company, department: Department, designation: Designation };
// Perform a bcrypt comparison even when the submitted email has no account.
const dummyPasswordHash = await bcrypt.hash(randomBytes(32).toString('hex'), passwordHashRounds);

async function createEmployee(input, account) {
  const { fullName, email, phone, dateOfBirth, gender, joinDate, company, department, designation, password } = input;
  const missingOptions = await Promise.all(Object.entries(organizationModels).map(async ([field, model]) => {
    const exists = await model.exists({ _id: input[field], isActive: true });
    return exists ? null : { field, message: 'Select an active option' };
  }));
  const errors = missingOptions.filter(Boolean);
  if (errors.length) throw new AppError('Validation failed', 400, errors);

  const passwordHash = await bcrypt.hash(password, passwordHashRounds);
  // Wait for the unique email index before accepting writes to a fresh database.
  await Employee.init();

  try {
    const employee = await Employee.create({
      fullName,
      email,
      phone,
      dateOfBirth,
      gender,
      joinDate,
      company,
      department,
      designation,
      passwordHash,
      ...account,
    });

    return { _id: employee._id.toString() };
  } catch (error) {
    if (error.code === 11000 && error.keyPattern?.email) {
      throw new AppError('An account with this email already exists', 409);
    }
    if (error.code === 11000 && error.keyPattern?._id && account.role === 'admin') {
      throw new AppError('An Admin account already exists', 409);
    }
    throw error;
  }
}

export function registerEmployee(input) {
  // Public registration always creates a pending employee account.
  return createEmployee(input, { role: 'employee', status: 'pending' });
}

export async function bootstrapFirstAdmin(input) {
  if (await Employee.exists({ role: 'admin' })) throw new AppError('An Admin account already exists', 409);

  // A reserved ID prevents concurrent setup commands from creating two first Admins.
  return createEmployee(input, { _id: '000000000000000000000001', role: 'admin', status: 'active' });
}

export async function loginEmployee({ email, password }) {
  const employee = await Employee.findOne({ email })
    .select('fullName email role status +passwordHash +passwordVersion').lean();
  const passwordMatches = await bcrypt.compare(password, employee?.passwordHash ?? dummyPasswordHash);

  if (!employee?.passwordHash || !passwordMatches) {
    throw new AppError('Invalid email or password', 401);
  }
  if (employee.status !== 'active') {
    throw new AppError('Account is not active', 403);
  }

  const session = new AuthSession({
    employeeId: employee._id,
    expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + sessionLifetimeMs),
    passwordVersion: employee.passwordVersion ?? 0,
  });
  const tokens = issueSessionTokens(session, session.refreshGeneration);
  session.refreshTokenHash = hashToken(tokens.refreshToken);
  await session.save();
  await syncLoginStatus(employee._id);

  return { tokens, employee: serializeAuthEmployee(employee) };
}

export async function refreshEmployeeSession(refreshToken) {
  const claims = readRefreshClaims(refreshToken);
  if (!claims) throw new AppError('Invalid or expired refresh token', 401);

  const session = await AuthSession.findOne(activeSessionFilter(claims))
    .select('+refreshTokenHash').lean();
  if (!session?.refreshTokenHash) throw new AppError('Invalid or expired refresh token', 401);

  if (claims.generation < session.refreshGeneration) {
    await deleteSession(claims, { ...activeSessionFilter(claims), refreshGeneration: { $gt: claims.generation } });
    throw new AppError('Refresh token already used. Please log in again.', 401);
  }

  const tokenHash = hashToken(refreshToken);
  if (claims.generation !== session.refreshGeneration || tokenHash !== session.refreshTokenHash) {
    throw new AppError('Invalid or expired refresh token', 401);
  }

  const employee = await Employee.findById(claims.sub).select('fullName email role status +passwordVersion').lean();
  if (employee?.status !== 'active' || !matchesPasswordVersion(session, employee)) {
    throw new AppError('Invalid or expired session', 401);
  }

  const nextGeneration = session.refreshGeneration + 1;
  const tokens = issueSessionTokens(session, nextGeneration);
  const rotation = await AuthSession.updateOne({
    ...activeSessionFilter(claims),
    refreshGeneration: claims.generation,
    refreshTokenHash: tokenHash,
  }, {
    $set: { refreshGeneration: nextGeneration, refreshTokenHash: hashToken(tokens.refreshToken) },
  });
  if (rotation.modifiedCount !== 1) throw new AppError('Session changed during refresh', 409);

  return { tokens, employee: serializeAuthEmployee(employee) };
}

export async function revokeSession(accessToken, refreshToken) {
  const claims = readSessionClaims(accessToken) ?? readRefreshClaims(refreshToken);
  if (claims) await deleteSession(claims);
}

async function deleteSession(claims, filter = { _id: claims.sid, employeeId: claims.sub }) {
  await AuthSession.deleteOne(filter);
  await syncLoginStatus(claims.sub);
}

export async function requestPasswordReset(email, sendEmail) {
  const now = Date.now();
  const token = randomBytes(32).toString('hex');
  const tokenHash = hashToken(token);
  const employee = await Employee.findOneAndUpdate({
    email,
    status: 'active',
    $or: [
      { 'passwordReset.issuedAt': { $exists: false } },
      { 'passwordReset.issuedAt': { $lte: new Date(now - resetCooldownMs) } },
    ],
  }, {
    $set: { passwordReset: {
      tokenHash, issuedAt: new Date(now), expiresAt: new Date(now + resetLifetimeMs),
    } },
  }).select('email').lean();
  if (!employee) return;

  const resetUrl = new URL('/reset-password', env.CLIENT_ORIGIN);
  resetUrl.hash = new URLSearchParams({ token }).toString();
  try {
    await sendEmail({ to: employee.email, resetUrl: resetUrl.href });
  } catch (error) {
    await Employee.updateOne({ _id: employee._id, 'passwordReset.tokenHash': tokenHash }, { $unset: { passwordReset: 1 } });
    throw error;
  }
}

export async function resetEmployeePassword({ token, password }) {
  const filter = { status: 'active', 'passwordReset.tokenHash': hashToken(token) };
  if (!await Employee.exists({ ...filter, 'passwordReset.expiresAt': { $gt: new Date() } })) {
    throw new AppError('Invalid or expired reset token', 400);
  }

  const passwordHash = await bcrypt.hash(password, passwordHashRounds);
  const result = await Employee.updateOne({ ...filter, 'passwordReset.expiresAt': { $gt: new Date() } }, {
    $set: { passwordHash, isLoggedIn: false },
    $inc: { passwordVersion: 1 },
    $unset: { passwordReset: 1, loginStatusSyncId: 1 },
  });
  if (result.modifiedCount !== 1) throw new AppError('Invalid or expired reset token', 400);
}
