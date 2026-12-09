import dotenv from 'dotenv';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// Resolve from this file so configuration also works when run from the repo root.
dotenv.config({
  path: fileURLToPath(new URL('../../.env', import.meta.url)),
  quiet: true,
});

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  JWT_SECRET: z.string().regex(/^[a-f\d]{64}$/i).optional(),
  SMTP_HOST: z.string().trim().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  SMTP_FROM: z.email().optional(),
  LEAVE_EMAIL_ENABLED: z.enum(['true', 'false']).default('true').transform(value => value === 'true'),
  CLOUDINARY_CLOUD_NAME: z.preprocess(
    (value) => typeof value === 'string' ? value.trim() || undefined : value,
    z.string().regex(/^[a-zA-Z0-9_-]+$/).optional(),
  ),
  CLOUDINARY_API_KEY: z.preprocess(
    (value) => typeof value === 'string' ? value.trim() || undefined : value,
    z.string().regex(/^\d+$/).optional(),
  ),
  CLOUDINARY_API_SECRET: z.preprocess(
    (value) => typeof value === 'string' ? value.trim() || undefined : value,
    z.string().min(1).optional(),
  ),
  MONGODB_URI: z.string().trim().regex(/^mongodb(?:\+srv)?:\/\/\S+$/),
  CLIENT_ORIGIN: z.string().trim().url().refine((value) => {
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol)
        && !url.username && !url.password
        && url.pathname === '/' && !url.search && !url.hash;
    } catch {
      return false;
    }
  }).transform((value) => new URL(value).origin),
}).superRefine((settings, context) => {
  if (settings.NODE_ENV === 'production' && !settings.JWT_SECRET) {
    context.addIssue({ code: 'custom', path: ['JWT_SECRET'], message: 'Required in production' });
  }
  if ((settings.SMTP_FROM || settings.SMTP_USER || settings.SMTP_PASSWORD) && !settings.SMTP_HOST) {
    context.addIssue({ code: 'custom', path: ['SMTP_HOST'], message: 'Required for email delivery' });
  }
  if (settings.SMTP_HOST && !settings.SMTP_FROM) {
    context.addIssue({ code: 'custom', path: ['SMTP_FROM'], message: 'Required for email delivery' });
  }
  if (Boolean(settings.SMTP_USER) !== Boolean(settings.SMTP_PASSWORD)) {
    context.addIssue({ code: 'custom', path: ['SMTP_USER', 'SMTP_PASSWORD'], message: 'Set both SMTP credentials' });
  }
  const storageFields = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'];
  if (storageFields.some((field) => settings[field])) {
    for (const field of storageFields) {
      if (!settings[field]) {
        context.addIssue({ code: 'custom', path: [field], message: 'Set all Cloudinary credentials' });
      }
    }
  }
});

const result = envSchema.safeParse(process.env);

if (!result.success) {
  const fields = [...new Set(result.error.issues.map((issue) => issue.path[0]))];
  // Only name invalid settings; configuration values can contain credentials.
  throw new Error(`Invalid environment configuration: ${fields.join(', ')}`);
}

export const env = {
  ...result.data,
  JWT_SECRET: result.data.JWT_SECRET ?? randomBytes(32).toString('hex'),
};
