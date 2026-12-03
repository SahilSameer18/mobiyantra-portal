import { randomUUID } from 'node:crypto';
import { Agent } from 'node:https';
import { env } from '../config/env.js';
import { getStorageClient, storageFolder } from '../config/storage.js';
import { AppError } from './AppError.js';
import { validateFile } from './fileValidation.js';

const uploadTimeoutMs = 15000;

function matchesUpload(result, expected) {
  if (!result || result.existing === true || result.public_id !== expected.publicId
      || result.type !== 'authenticated' || result.resource_type !== expected.resourceType
      || result.bytes !== expected.sizeBytes) return false;
  if (result.asset_folder !== undefined && result.asset_folder !== expected.folder) return false;
  if (expected.mimeType === 'image/jpeg') return ['jpg', 'jpeg'].includes(result.format);
  if (expected.mimeType === 'image/png') return result.format === 'png';
  return result.format === undefined || result.format === 'pdf';
}

// Internal helper only. The consuming module authorizes the operation and saves
// the returned reference; storage never creates an Employee/Payslip record.
export async function uploadPrivateFile(input, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['buffer', 'purpose'].includes(key))
      || !options || typeof options !== 'object' || Array.isArray(options)
      || Object.keys(options).some((key) => key !== 'signal')
      || (options.signal !== undefined && !(options.signal instanceof AbortSignal))) {
    throw new AppError('Invalid file upload input', 400);
  }
  const { buffer, purpose } = input;
  const { signal } = options;
  if (signal?.aborted) throw new AppError('File upload was cancelled', 400);
  const file = await validateFile({ buffer, purpose }, { signal });
  if (signal?.aborted) throw new AppError('File upload was cancelled', 400);
  const client = getStorageClient();
  const operationId = randomUUID();
  const resourceType = purpose === 'payslip' ? 'raw' : 'image';
  const folder = `${storageFolder}/${purpose}`;
  const publicId = `${folder}/${operationId}${resourceType === 'raw' ? '.pdf' : ''}`;

  return new Promise((resolve, reject) => {
    // An upload-specific agent lets cancellation destroy the underlying request,
    // not just the SDK's wrapper stream, without disturbing other uploads.
    const agent = new Agent({ keepAlive: false });
    let stream;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      stream?.destroy();
      agent.destroy();
      if (error) {
        // Only our generated correlation and safe category are logged. A failed
        // request may still have stored an object; never automatically retry it.
        console.warn('Private file upload failed', {
          environment: env.NODE_ENV, purpose, operationId,
          category: error.statusCode === 504 ? 'timeout' : error.statusCode === 400 ? 'cancelled' : 'provider',
        });
        reject(error);
      } else {
        resolve({
          storageKey: `cld:v1:${env.NODE_ENV}:${purpose}:${operationId}`,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
        });
      }
    };
    const abort = () => finish(new AppError('File upload was cancelled', 400));
    const deadline = () => finish(new AppError('File storage timed out', 504));
    const timer = setTimeout(deadline, uploadTimeoutMs);
    const failed = (error) => {
      if (error?.name === 'TimeoutError' || error?.http_code === 499
          || ['ETIMEDOUT', 'ESOCKETTIMEDOUT'].includes(error?.code)) return deadline();
      finish(new AppError('File storage upload failed', 502));
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    try {
      stream = client.uploader.upload_stream({
        resource_type: resourceType, type: 'authenticated',
        public_id: publicId, asset_folder: folder,
        overwrite: false, timeout: uploadTimeoutMs, agent,
      }, (error, result) => {
        if (settled) return;
        if (error) return failed(error);
        if (!matchesUpload(result, { publicId, resourceType, folder, ...file })) {
          return finish(new AppError('File storage returned an invalid upload result', 502));
        }
        finish(null);
      });
      stream.on('error', failed);
      if (settled) stream.destroy();
      else stream.end(file.buffer);
    } catch (error) { failed(error); }
  });
}
