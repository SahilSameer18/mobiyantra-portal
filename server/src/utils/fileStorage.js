import { randomUUID } from 'node:crypto';
import https, { Agent } from 'node:https';
import { Transform } from 'node:stream';
import { env } from '../config/env.js';
import { getStorageClient, storageFolder } from '../config/storage.js';
import { AppError } from './AppError.js';
import { getFilePolicy, validateFile } from './fileValidation.js';

const uploadTimeoutMs = 15000;

function parseStoredFile(metadata) {
  const invalid = () => new AppError('Stored file metadata is invalid', 500);
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)
      || Object.keys(metadata).length !== 3
      || Object.keys(metadata).some((key) => !['storageKey', 'mimeType', 'sizeBytes'].includes(key))
      || typeof metadata.storageKey !== 'string' || typeof metadata.mimeType !== 'string') throw invalid();
  const match = /^cld:v1:(development|test|production):(profilePhoto|payslip|leaveAttachment|assetRequestPhoto):([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.exec(metadata.storageKey);
  if (!match || match[1] !== env.NODE_ENV) throw invalid();
  const purpose = match[2];
  const policy = getFilePolicy(purpose);
  if (!Number.isSafeInteger(metadata.sizeBytes) || metadata.sizeBytes < 1 || metadata.sizeBytes > policy.maxBytes
      || !Object.hasOwn(policy.types, metadata.mimeType)) throw invalid();
  const resourceType = metadata.mimeType === 'application/pdf' ? 'raw' : 'image';
  return {
    publicId: `${storageFolder}/${purpose}/${match[3]}${resourceType === 'raw' ? '.pdf' : ''}`,
    resourceType,
    format: metadata.mimeType === 'image/jpeg' ? 'jpg' : metadata.mimeType === 'image/png' ? 'png' : 'pdf',
  };
}

// Internal allocation for the durable journal, before an outbound provider call.
export function createPrivateFileMetadata({ purpose, mimeType, sizeBytes, operationId = randomUUID() }) {
  getFilePolicy(purpose);
  if (typeof operationId !== 'string') throw new AppError('Invalid file operation ID', 500);
  const metadata = { storageKey: `cld:v1:${env.NODE_ENV}:${purpose}:${operationId}`, mimeType, sizeBytes };
  parseStoredFile(metadata);
  return metadata;
}

// Authorization belongs to the consuming module. Pass only its selected private
// metadata, never a client-supplied key/URL. Destroy unused streams promptly.
export async function openPrivateFile(metadata, { signal } = {}) {
  const stored = parseStoredFile(metadata);
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new AppError('Invalid file read options', 500);
  if (signal?.aborted) throw new AppError('File read was cancelled', 400);
  const client = getStorageClient();
  let url;
  try {
    url = new URL(client.utils.private_download_url(stored.publicId, stored.format, {
      resource_type: stored.resourceType, type: 'authenticated',
      expires_at: Math.floor(Date.now() / 1000) + 60,
    }));
    if (url.protocol !== 'https:' || url.hostname !== 'api.cloudinary.com' || url.port
        || url.username || url.password || url.hash
        || url.pathname !== `/v1_1/${env.CLOUDINARY_CLOUD_NAME}/${stored.resourceType}/download`
        || url.searchParams.get('public_id') !== stored.publicId) throw new Error('Unexpected destination');
  } catch { throw new AppError('File storage read failed', 502); }

  return new Promise((resolve, reject) => {
    const agent = new Agent({ keepAlive: false });
    let request;
    let response;
    let stream;
    let opened = false;
    let finished = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      response?.destroy();
      request?.destroy();
      agent.destroy();
    };
    const fail = (error) => {
      if (finished) return;
      finished = true;
      cleanup();
      if (opened) stream.destroy(error);
      else { stream?.destroy(); reject(error); }
    };
    const upstreamError = () => fail(new AppError('File storage read failed', 502));
    const abort = () => fail(new AppError('File read was cancelled', 400));
    const timer = setTimeout(() => fail(new AppError('File storage timed out', 504)), 15000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    try {
      request = https.get(url, { agent, headers: { 'Accept-Encoding': 'identity' } }, (source) => {
        response = source;
        response.on('error', upstreamError);
        response.once('aborted', upstreamError);
        response.once('close', () => { if (!response.readableEnded) upstreamError(); });
        if (finished) { response.destroy(); return; }
        if (source.statusCode === 404) return fail(new AppError('File is unavailable', 404));
        const mimeType = typeof source.headers['content-type'] === 'string'
          ? source.headers['content-type'].split(';')[0].trim().toLowerCase() : null;
        const length = source.headers['content-length'];
        const encoding = source.headers['content-encoding'];
        if (source.statusCode !== 200 || mimeType !== metadata.mimeType
            || (encoding !== undefined && encoding !== 'identity')
            || (length !== undefined && (typeof length !== 'string' || !/^\d+$/.test(length) || Number(length) !== metadata.sizeBytes))) {
          return upstreamError();
        }
        let received = 0;
        stream = new Transform({
          transform(chunk, encoding, callback) {
            received += chunk.length;
            if (received > metadata.sizeBytes) return callback(new AppError('File storage returned inconsistent content', 502));
            callback(null, chunk);
          },
          flush(callback) {
            callback(received === metadata.sizeBytes ? null : new AppError('File storage returned incomplete content', 502));
          },
        });
        // This listener also prevents an early source failure becoming unhandled
        // before the awaiting caller can attach its own stream error handling.
        stream.on('error', (error) => fail(error));
        stream.once('end', () => { if (!finished) { finished = true; cleanup(); } });
        stream.once('close', () => { if (!finished) { finished = true; cleanup(); } });
        opened = true;
        resolve({ stream, mimeType: metadata.mimeType, sizeBytes: metadata.sizeBytes });
        source.pipe(stream);
      });
      request.on('error', upstreamError);
      if (finished) request.destroy();
    } catch { upstreamError(); }
  });
}

function matchesUpload(result, expected) {
  if (!result || result.existing === true || result.public_id !== expected.publicId
      || result.type !== 'authenticated' || result.resource_type !== expected.resourceType
      || result.bytes !== expected.sizeBytes) return false;
  if (result.asset_folder !== undefined && result.asset_folder !== expected.folder) return false;
  if (expected.mimeType === 'image/jpeg') return ['jpg', 'jpeg'].includes(result.format);
  if (expected.mimeType === 'image/png') return result.format === 'png';
  return result.format === undefined || result.format === 'pdf';
}

// Delete only a module-authorized, confirmed-unused object. This operation does
// not clear a database reference or establish the company's retention policy.
export async function deletePrivateFile(metadata, { signal } = {}) {
  const stored = parseStoredFile(metadata);
  const [, , environment, purpose, operationId] = metadata.storageKey.split(':');
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new AppError('Invalid file deletion options', 500);
  if (signal?.aborted) throw new AppError('File deletion was cancelled', 400);
  const client = getStorageClient();
  return new Promise((resolve, reject) => {
    const agent = new Agent({ keepAlive: false });
    let settled = false;
    const finish = (error, deleted) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      agent.destroy();
      if (error) {
        try {
          console.warn('Private file deletion failed', {
            environment, purpose, operationId,
            category: error.statusCode === 504 ? 'timeout' : error.statusCode === 400 ? 'cancelled' : 'provider',
          });
        } catch {
          // Diagnostics are best effort; preserve the original rejection even
          // if logging fails. The module owns reliable cleanup recording.
        }
        reject(error);
      } else resolve({ deleted });
    };
    const abort = () => finish(new AppError('File deletion was cancelled', 400));
    const deadline = () => finish(new AppError('File storage timed out', 504));
    const timer = setTimeout(deadline, 15000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    try {
      client.uploader.destroy(stored.publicId, {
        resource_type: stored.resourceType, type: 'authenticated', invalidate: true,
        timeout: 15000, agent, disable_promises: true,
      }, (error, result) => {
        if (settled) return;
        if (error) {
          if (error.name === 'TimeoutError' || error.http_code === 499
              || ['ETIMEDOUT', 'ESOCKETTIMEDOUT'].includes(error.code)) return deadline();
          return finish(new AppError('File storage deletion failed', 502));
        }
        if (result?.result === 'ok') return finish(null, true);
        if (result?.result === 'not found') return finish(null, false);
        finish(new AppError('File storage returned an invalid deletion result', 502));
      });
    } catch { finish(new AppError('File storage deletion failed', 502)); }
  });
}

// Internal helper only. The consuming module authorizes the operation and saves
// the returned reference; storage never creates an Employee/Payslip record.
export async function uploadPrivateFile(input, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['buffer', 'purpose'].includes(key))
      || !options || typeof options !== 'object' || Array.isArray(options)
      || Object.keys(options).some((key) => !['signal', 'operationId'].includes(key))
      || (options.operationId !== undefined && (typeof options.operationId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(options.operationId)))
      || (options.signal !== undefined && !(options.signal instanceof AbortSignal))) {
    throw new AppError('Invalid file upload input', 400);
  }
  const { buffer, purpose } = input;
  const { signal } = options;
  if (signal?.aborted) throw new AppError('File upload was cancelled', 400);
  const file = await validateFile({ buffer, purpose }, { signal });
  if (signal?.aborted) throw new AppError('File upload was cancelled', 400);
  const client = getStorageClient();
  const operationId = options.operationId ?? randomUUID();
  const resourceType = file.mimeType === 'application/pdf' ? 'raw' : 'image';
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
        try {
          console.warn('Private file upload failed', {
            environment: env.NODE_ENV, purpose, operationId,
            category: error.statusCode === 504 ? 'timeout' : error.statusCode === 400 ? 'cancelled' : 'provider',
          });
        } catch {
          // A diagnostics failure must not leave the upload promise unsettled.
        }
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
