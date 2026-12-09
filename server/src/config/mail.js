import nodemailer from 'nodemailer';
import { env } from './env.js';

const smtp = env.SMTP_HOST ? nodemailer.createTransport({
  host: env.SMTP_HOST,
  port: env.SMTP_PORT,
  secure: env.SMTP_PORT === 465,
  requireTLS: env.SMTP_PORT !== 465,
  auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } : undefined,
  connectionTimeout: 5000,
  greetingTimeout: 5000,
  socketTimeout: 10000,
}) : null;

export const sendPasswordResetEmail = smtp && (async ({ to, resetUrl }) => {
  await smtp.sendMail({
    from: env.SMTP_FROM,
    to,
    subject: 'Reset your Mobiyantra HRMS password',
    text: `Use this link within 15 minutes to reset your password:\n${resetUrl}\n\nIf you did not request this, you can ignore this email.`,
  });
});

export const sendLeaveDecisionEmail = smtp && (async ({ to, subject, text, html, messageId }) => {
  const result = await smtp.sendMail({
    from: { name: 'Mobiyantra Work Portal', address: env.SMTP_FROM },
    to, subject, text, html, messageId,
  });
  if (!result.accepted?.some(address => address.toLowerCase() === to.toLowerCase())) {
    const error = new Error('Leave email recipient was not accepted');
    error.code = 'EENVELOPE';
    error.responseCode = 550;
    throw error;
  }
});
