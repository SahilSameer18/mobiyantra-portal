import { createHash, randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { isObjectIdOrHexString } from 'mongoose';
import { env } from '../../config/env.js';

export const sessionCookieName = 'hrms_session';
export const refreshCookieName = 'hrms_refresh';
export const sessionLifetimeMs = 10 * 24 * 60 * 60 * 1000;
const accessLifetimeSeconds = 15 * 60;
const jwtAlgorithm = 'HS256';
const jwtIssuer = 'mobiyantra-portal';
const accessAudience = 'mobiyantra-portal-web';
const refreshAudience = 'mobiyantra-portal-refresh';

export const sessionCookieOptions = {
  httpOnly: true,
  secure: env.NODE_ENV === 'production',
  sameSite: 'lax',
  path: '/api',
};

export const refreshCookieOptions = { ...sessionCookieOptions, path: '/api/auth' };

function readClaims(token, audience) {
  if (typeof token !== 'string') return null;

  try {
    const claims = jwt.verify(token, env.JWT_SECRET, {
      issuer: jwtIssuer,
      audience,
      algorithms: [jwtAlgorithm],
    });

    if (Number.isInteger(claims?.exp) && isObjectIdOrHexString(claims.sub)
      && isObjectIdOrHexString(claims.sid)) return claims;
  } catch {
    // An invalid or expired token does not identify a session.
  }

  return null;
}

export function readSessionClaims(token) {
  return readClaims(token, accessAudience);
}

export function readRefreshClaims(token) {
  const claims = readClaims(token, refreshAudience);
  if (!claims || !Number.isSafeInteger(claims.generation) || claims.generation < 0) return null;
  return claims;
}

export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

export function issueSessionTokens(session, generation) {
  const refreshExpiry = Math.floor(session.expiresAt.getTime() / 1000);
  const accessExpiry = Math.min(Math.floor(Date.now() / 1000) + accessLifetimeSeconds, refreshExpiry);
  const options = { algorithm: jwtAlgorithm, issuer: jwtIssuer, subject: session.employeeId.toString() };
  const sid = session._id.toString();

  const accessToken = jwt.sign({ sid, exp: accessExpiry }, env.JWT_SECRET, {
    ...options,
    audience: accessAudience,
    jwtid: randomBytes(16).toString('hex'),
  });
  // The signed generation identifies replays without storing used token hashes indefinitely.
  const refreshToken = jwt.sign({ sid, generation, exp: refreshExpiry }, env.JWT_SECRET, {
    ...options,
    audience: refreshAudience,
    jwtid: randomBytes(32).toString('hex'),
  });

  return {
    accessToken,
    accessExpiresAt: new Date(accessExpiry * 1000),
    refreshToken,
    refreshExpiresAt: new Date(refreshExpiry * 1000),
  };
}

export function serializeAuthEmployee({ id, _id = id, fullName, email, role, status }) {
  return {
    _id: _id.toString(),
    fullName,
    email,
    role,
    status,
  };
}
