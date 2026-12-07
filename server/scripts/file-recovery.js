import mongoose from 'mongoose';
import { connectDB } from '../src/config/db.js';
import { AppError } from '../src/utils/AppError.js';

// Inspection must not create collections/indexes as a connection side effect.
// Set these BEFORE compiling any models; the normal application owns indexes.
mongoose.set('autoCreate', false);
mongoose.set('autoIndex', false);
const { operationIdPattern } = await import('../src/modules/storage/file-operation.model.js');
const { inspectFileOperations, reconcileFileUpload, abandonFileUpload, processFileCleanup } = await import('../src/modules/storage/file-operation.service.js');

try {
  const args = process.argv.slice(2);
  const actions = args.filter(arg => ['--confirm-upload', '--queue-cleanup', '--retry-delete'].includes(arg));
  const action = actions[0];
  const ids = args.filter(arg => arg.startsWith('--id='));
  const id = ids[0]?.slice(5);
  if (ids.length > 1 || actions.length > 1 || (id !== undefined && !operationIdPattern.test(id))
      || args.some(arg => !['--list', '--confirm-upload', '--queue-cleanup', '--retry-delete'].includes(arg) && !arg.startsWith('--id='))
      || (action && (!id || args.includes('--list')))) {
    throw new AppError('Usage: file:recovery -- [--list | --id=<UUID> | --confirm-upload/--queue-cleanup/--retry-delete --id=<UUID>]', 400);
  }
  await connectDB();
  if (action === '--retry-delete') {
    const result = await processFileCleanup({ id });
    console.log(result.deleted ? 'Eligible file deleted.' : 'Eligible file was already absent.');
  } else if (action === '--confirm-upload') {
    await reconcileFileUpload({ id });
    console.log('Upload confirmed by a complete private read. No file was deleted.');
  } else if (action === '--queue-cleanup') {
    await abandonFileUpload({ id });
    console.log('Confirmed unused candidate queued. No file was deleted.');
  } else {
    // IDs and safe states only; no keys, owners, evidence or provider URLs.
    console.log(JSON.stringify(await inspectFileOperations({ id }), null, 2));
  }
} catch (error) {
  console.error(error instanceof AppError ? error.message : 'File recovery failed; check database/storage access.');
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
