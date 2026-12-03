import { readFile } from 'node:fs/promises';
import mongoose from 'mongoose';
import { connectDB } from '../src/config/db.js';
import { bootstrapFirstAdmin } from '../src/modules/auth/auth.service.js';
import { validateSignup } from '../src/modules/auth/auth.validation.js';
import { AppError } from '../src/utils/AppError.js';

const [inputFile] = process.argv.slice(2);

try {
  if (!inputFile) throw new AppError('Usage: npm run admin:bootstrap -- <private-json-file>');

  // The operator supplies credentials in a private file. Never print its contents.
  const json = await readFile(inputFile, 'utf8');
  const input = validateSignup(JSON.parse(json.replace(/^\uFEFF/, '')));
  await connectDB();
  const admin = await bootstrapFirstAdmin(input);
  console.log(`Admin account provisioned (${admin._id})`);
} catch (error) {
  if (error instanceof AppError) {
    const fields = error.errors?.map(({ field }) => field).join(', ');
    console.error(fields ? `${error.message}: ${fields}` : error.message);
  } else {
    console.error('Admin setup failed. Check the private JSON file and database configuration.');
  }
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
