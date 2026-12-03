import { sendPasswordResetEmail } from '../../config/mail.js';
import { AppError } from '../../utils/AppError.js';
import {
  refreshCookieName, refreshCookieOptions, serializeAuthEmployee, sessionCookieName, sessionCookieOptions,
} from './auth.session.js';
import {
  loginEmployee, refreshEmployeeSession, registerEmployee, requestPasswordReset,
  resetEmployeePassword, revokeSession,
} from './auth.service.js';
import { validateForgotPassword, validateLogin, validateResetPassword, validateSignup } from './auth.validation.js';

function setSessionCookies(res, tokens) {
  res.cookie(sessionCookieName, tokens.accessToken, { ...sessionCookieOptions, expires: tokens.accessExpiresAt });
  res.cookie(refreshCookieName, tokens.refreshToken, { ...refreshCookieOptions, expires: tokens.refreshExpiresAt });
}

function clearSessionCookies(res) {
  res.clearCookie(sessionCookieName, sessionCookieOptions);
  res.clearCookie(refreshCookieName, refreshCookieOptions);
}

export async function signup(req, res) {
  const input = validateSignup(req.body);
  const registration = await registerEmployee(input);

  res.status(201).json({
    success: true,
    message: 'Registration successful. Please wait for Admin approval.',
    data: registration,
  });
}

export async function login(req, res) {
  const input = validateLogin(req.body);
  const { tokens, employee } = await loginEmployee(input);

  setSessionCookies(res, tokens);
  res.status(200).json({ success: true, message: 'Login successful', data: employee });
}

export async function refresh(req, res) {
  const { tokens, employee } = await refreshEmployeeSession(req.cookies?.[refreshCookieName]);
  setSessionCookies(res, tokens);
  res.json({ success: true, message: 'Session refreshed', data: employee });
}

export function getCurrentAccount(req, res) {
  res.json({ success: true, message: 'Account retrieved', data: serializeAuthEmployee(req.user) });
}

export async function logout(req, res) {
  await revokeSession(req.cookies?.[sessionCookieName], req.cookies?.[refreshCookieName]);
  clearSessionCookies(res);
  res.json({ success: true, message: 'Logout successful' });
}

export function forgotPassword(req, res) {
  const { email } = validateForgotPassword(req.body);
  if (!sendPasswordResetEmail) throw new AppError('Password recovery email is not configured', 503);

  res.status(202).json({ success: true, message: 'If the account is eligible, a password reset link will be sent' });
  // Send after the response so delivery timing does not reveal which accounts exist.
  void requestPasswordReset(email, sendPasswordResetEmail).catch(() => console.error('Password reset email could not be sent'));
}

export async function resetPassword(req, res) {
  await resetEmployeePassword(validateResetPassword(req.body));
  clearSessionCookies(res);
  res.json({ success: true, message: 'Password reset successful. Please log in again.' });
}
