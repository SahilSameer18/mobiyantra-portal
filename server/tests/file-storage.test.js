import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test, { before } from 'node:test';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';

// Fictional credentials only. All provider I/O is replaced in these tests.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/hrms_test';
process.env.CLIENT_ORIGIN = 'http://localhost:5173';
process.env.CLOUDINARY_CLOUD_NAME = 'fictional-cloud';
process.env.CLOUDINARY_API_KEY = '123456';
process.env.CLOUDINARY_API_SECRET = 'fictional-secret';
const { uploadPrivateFile } = await import('../src/utils/fileStorage.js');
const { getStorageClient } = await import('../src/config/storage.js');
const { env } = await import('../src/config/env.js');
const client = getStorageClient();
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
let jpeg;
let pdf;
before(async () => {
  jpeg = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#336699' } }).jpeg().toBuffer();
  const document = await PDFDocument.create(); document.addPage([100, 100]);
  pdf = Buffer.from(await document.save());
});

function provider(t, onUpload) {
  const calls = [];
  const warnings = t.mock.method(console, 'warn', () => {});
  t.mock.method(client.uploader, 'upload_stream', (options, callback) => {
    const stream = new PassThrough();
    const call = { options, callback, stream, chunks: [] };
    call.destroy = t.mock.method(options.agent, 'destroy');
    stream.on('data', (chunk) => call.chunks.push(chunk));
    stream.on('finish', () => {
      call.bytes = Buffer.concat(call.chunks);
      if (onUpload) onUpload(call);
      else callback(null, responseFor(call));
    });
    calls.push(call);
    return stream;
  });
  return { calls, warnings };
}

function responseFor(call, overrides = {}) {
  return {
    public_id: call.options.public_id, resource_type: call.options.resource_type,
    type: 'authenticated', bytes: call.bytes.length, asset_folder: call.options.asset_folder,
    ...(call.options.resource_type === 'image' ? { format: call.bytes[0] === 255 ? 'jpg' : 'png' } : {}),
    secure_url: 'https://provider.example/private-url', signature: 'private-signature',
    ...overrides,
  };
}

test('private upload revalidates PNG/JPEG/PDF and returns only safe metadata with fresh IDs', async (t) => {
  const { calls } = provider(t);
  const keys = [];
  for (const [buffer, purpose, mimeType] of [[png, 'profilePhoto', 'image/png'], [jpeg, 'profilePhoto', 'image/jpeg'], [pdf, 'payslip', 'application/pdf'], [png, 'profilePhoto', 'image/png']]) {
    const result = await uploadPrivateFile({ buffer, purpose });
    keys.push(result.storageKey);
    assert.deepEqual(Object.keys(result).sort(), ['mimeType', 'sizeBytes', 'storageKey']);
    assert.equal(result.mimeType, mimeType);
    assert.equal(result.sizeBytes, buffer.length);
    assert.match(result.storageKey, new RegExp(`^cld:v1:test:${purpose}:[a-f0-9-]{36}$`));
    const call = calls.at(-1);
    const id = result.storageKey.split(':').at(-1);
    assert.equal(call.options.public_id, `portal/test/${purpose}/${id}${purpose === 'payslip' ? '.pdf' : ''}`);
    assert.equal(call.options.type, 'authenticated');
    assert.equal(call.options.resource_type, purpose === 'payslip' ? 'raw' : 'image');
    assert.equal(call.options.asset_folder, `portal/test/${purpose}`);
    assert.equal(call.options.overwrite, false);
    assert.equal(call.options.timeout, 15000);
    assert.equal(call.options.transformation, undefined);
    assert.equal(call.options.upload_preset, undefined);
    assert.deepEqual(call.bytes, buffer);
    assert.equal(call.destroy.mock.callCount(), 1);
    assert.equal(call.stream.destroyed, true);
  }
  assert.equal(new Set(keys).size, 4);
});

test('invalid input, corrupt bytes, size limits and forged provider options make no provider call', async (t) => {
  const { calls } = provider(t);
  for (const [input, status] of [
    [undefined, 400], [null, 400], [[], 400], [{ buffer: Buffer.alloc(0), purpose: 'profilePhoto' }, 400],
    [{ buffer: png.subarray(0, 35), purpose: 'profilePhoto' }, 400],
    [{ buffer: png, purpose: 'repair' }, 500],
    [{ buffer: pdf, purpose: 'profilePhoto' }, 400],
    [{ buffer: Buffer.alloc(2 * 1024 * 1024 + 1), purpose: 'profilePhoto' }, 413],
    [{ buffer: Buffer.alloc(5 * 1024 * 1024 + 1), purpose: 'payslip' }, 413],
    [{ buffer: png, purpose: 'profilePhoto', public_id: 'client/path' }, 400],
    [{ buffer: png, purpose: 'profilePhoto', mimeType: 'image/png' }, 400],
  ]) await assert.rejects(uploadPrivateFile(input), (error) => error.statusCode === status);
  await assert.rejects(uploadPrivateFile({ buffer: png, purpose: 'profilePhoto' }, { signal: {} }), (error) => error.statusCode === 400);
  assert.equal(calls.length, 0);
});

test('unconfigured storage rejects a valid file with 503 and does not call the provider', async (t) => {
  const { calls } = provider(t);
  const secret = env.CLOUDINARY_API_SECRET;
  env.CLOUDINARY_API_SECRET = undefined;
  try {
    await assert.rejects(uploadPrivateFile({ buffer: png, purpose: 'profilePhoto' }), (error) => error.statusCode === 503);
  } finally { env.CLOUDINARY_API_SECRET = secret; }
  assert.equal(calls.length, 0);
});

test('provider errors are sanitized and logged with only a generated operation correlation', async (t) => {
  const { calls, warnings } = provider(t, (call) => call.callback({ message: 'fictional-secret https://private.example?signature=secret', http_code: 403 }));
  await assert.rejects(uploadPrivateFile({ buffer: png, purpose: 'profilePhoto' }), (error) => {
    assert.equal(error.statusCode, 502);
    assert.equal(error.message, 'File storage upload failed');
    return true;
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].destroy.mock.callCount(), 1);
  assert.equal(warnings.mock.callCount(), 1);
  const details = warnings.mock.calls[0].arguments[1];
  assert.deepEqual(Object.keys(details).sort(), ['category', 'environment', 'operationId', 'purpose']);
  assert.ok(!JSON.stringify(warnings.mock.calls).includes('fictional-secret'));
  assert.ok(!JSON.stringify(warnings.mock.calls).includes('private.example'));
});

test('incomplete or inconsistent provider results cannot produce a stored reference', async (t) => {
  let overrides;
  const { calls } = provider(t, (call) => call.callback(null, overrides === null ? null : responseFor(call, overrides)));
  for (overrides of [null, { bytes: undefined }, { bytes: png.length + 1 }, { public_id: 'wrong-id' }, { type: 'upload' }, { resource_type: 'raw' }, { format: 'jpg' }, { asset_folder: 'other-project' }, { existing: true }]) {
    await assert.rejects(uploadPrivateFile({ buffer: png, purpose: 'profilePhoto' }), (error) => error.statusCode === 502);
  }
  assert.equal(calls.length, 9);
});

test('provider timeout errors map to 504 with a single attempt', async (t) => {
  const { calls } = provider(t, (call) => call.callback({ name: 'TimeoutError', http_code: 499, message: 'private provider details' }));
  await assert.rejects(uploadPrivateFile({ buffer: png, purpose: 'profilePhoto' }), (error) => error.statusCode === 504);
  assert.equal(calls.length, 1);
});

test('already-cancelled uploads make no provider call', async (t) => {
  const { calls } = provider(t);
  await assert.rejects(uploadPrivateFile({ buffer: png, purpose: 'profilePhoto' }, { signal: AbortSignal.abort() }), (error) => error.statusCode === 400);
  assert.equal(calls.length, 0);
});

test('cancellation closes local resources and ignores late provider success', async (t) => {
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const { calls, warnings } = provider(t, started);
  const abort = new AbortController();
  const result = uploadPrivateFile({ buffer: png, purpose: 'profilePhoto' }, { signal: abort.signal });
  await ready;
  abort.abort();
  await assert.rejects(result, (error) => error.statusCode === 400);
  calls[0].callback(null, responseFor(calls[0]));
  assert.equal(calls[0].stream.destroyed, true);
  assert.equal(calls[0].destroy.mock.callCount(), 1);
  assert.equal(warnings.mock.callCount(), 1);
});

test('absolute upload deadline closes resources and ignores a later callback', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const { calls } = provider(t, started);
  const result = uploadPrivateFile({ buffer: png, purpose: 'profilePhoto' });
  await ready;
  t.mock.timers.tick(15000);
  await assert.rejects(result, (error) => error.statusCode === 504);
  calls[0].callback(null, responseFor(calls[0]));
  assert.equal(calls[0].stream.destroyed, true);
  assert.equal(calls[0].destroy.mock.callCount(), 1);
});

test('synchronous SDK exceptions and stream errors are safe failures', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const sdk = t.mock.method(client.uploader, 'upload_stream', () => { throw new Error('fictional-secret'); });
  await assert.rejects(uploadPrivateFile({ buffer: png, purpose: 'profilePhoto' }), (error) => error.statusCode === 502 && !error.message.includes('fictional-secret'));
  sdk.mock.mockImplementation(() => {
    const stream = new PassThrough();
    queueMicrotask(() => stream.destroy(new Error('private stream failure')));
    return stream;
  });
  await assert.rejects(uploadPrivateFile({ buffer: png, purpose: 'profilePhoto' }), (error) => error.statusCode === 502);
});
