import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import https from 'node:https';
import { once } from 'node:events';
import express from 'express';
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
const { uploadPrivateFile, openPrivateFile, deletePrivateFile, createPrivateFileMetadata } = await import('../src/utils/fileStorage.js');
const { errorHandler } = await import('../src/middlewares/errorHandler.js');
const { AppError } = await import('../src/utils/AppError.js');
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

test('Leave image/PDF and Assets image purposes use canonical authenticated IDs and durable allocation', async (t) => {
  const { calls } = provider(t);
  const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  for (const [buffer, purpose, mimeType] of [[png, 'leaveAttachment', 'image/png'], [pdf, 'leaveAttachment', 'application/pdf'], [jpeg, 'assetRequestPhoto', 'image/jpeg']]) {
    const expected = createPrivateFileMetadata({ purpose, mimeType, sizeBytes: buffer.length, operationId: id });
    const actual = await uploadPrivateFile({ buffer, purpose }, { operationId: id });
    assert.deepEqual(actual, expected);
    const call = calls.at(-1);
    assert.equal(call.options.resource_type, mimeType === 'application/pdf' ? 'raw' : 'image');
    assert.equal(call.options.public_id, `portal/test/${purpose}/${id}${mimeType === 'application/pdf' ? '.pdf' : ''}`);
    assert.equal(call.options.overwrite, false);
  }
  await assert.rejects(uploadPrivateFile({ buffer: pdf, purpose: 'assetRequestPhoto' }), error => error.statusCode === 400);
  await assert.rejects(uploadPrivateFile({ buffer: png, purpose: 'leaveAttachment' }, { operationId: 'unsafe/path' }), error => error.statusCode === 400);
  await assert.rejects(uploadPrivateFile({ buffer: png, purpose: 'leaveAttachment' }, { operationId: [id] }), error => error.statusCode === 400);
  assert.throws(() => createPrivateFileMetadata({ purpose: ['leaveAttachment'], mimeType: 'image/png', sizeBytes: png.length }), error => error.statusCode === 500);
  assert.equal(calls.length, 3);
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

test('upload diagnostics failure does not hide or hang the original provider error', async (t) => {
  const { calls, warnings } = provider(t, (call) => call.callback({ message: 'private provider details', http_code: 403 }));
  warnings.mock.mockImplementation(() => { throw new Error('Logger unavailable'); });
  await assert.rejects(uploadPrivateFile({ buffer: png, purpose: 'profilePhoto' }), (error) => error.statusCode === 502 && error.message === 'File storage upload failed');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].destroy.mock.callCount(), 1);
  assert.equal(calls[0].stream.destroyed, true);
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

function fileMetadata(buffer = png, purpose = 'profilePhoto', mimeType = 'image/png') {
  return { storageKey: `cld:v1:test:${purpose}:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`, mimeType, sizeBytes: buffer.length };
}

function readProvider(t, settings = {}) {
  const calls = [];
  t.mock.method(https, 'get', (url, options, callback) => {
    const request = new PassThrough();
    const source = new PassThrough();
    source.statusCode = settings.status ?? 200;
    source.headers = { 'content-type': 'image/png', ...settings.headers };
    const call = { url, options, request, source };
    call.destroy = t.mock.method(options.agent, 'destroy');
    calls.push(call);
    if (!settings.holdHeaders) queueMicrotask(() => {
      callback(source);
      if (!settings.holdBody) queueMicrotask(() => source.end(settings.body ?? png));
    });
    return request;
  });
  return calls;
}

async function readBytes(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test('private reader signs the canonical destination and streams PNG/JPEG/PDF without exposing URLs', async (t) => {
  const settings = {};
  const calls = readProvider(t, settings);
  for (const [buffer, purpose, mimeType] of [[png, 'profilePhoto', 'image/png'], [jpeg, 'profilePhoto', 'image/jpeg'], [pdf, 'payslip', 'application/pdf'], [png, 'leaveAttachment', 'image/png'], [pdf, 'leaveAttachment', 'application/pdf'], [jpeg, 'assetRequestPhoto', 'image/jpeg']]) {
    settings.body = buffer;
    settings.headers = { 'content-type': `${mimeType}; charset=binary`, 'content-length': String(buffer.length) };
    const result = await openPrivateFile(fileMetadata(buffer, purpose, mimeType));
    assert.deepEqual(Object.keys(result).sort(), ['mimeType', 'sizeBytes', 'stream']);
    assert.equal(result.mimeType, mimeType);
    assert.equal(result.sizeBytes, buffer.length);
    assert.deepEqual(await readBytes(result.stream), buffer);
    const call = calls.at(-1);
    assert.equal(call.url.hostname, 'api.cloudinary.com');
    assert.equal(call.url.searchParams.get('type'), 'authenticated');
    assert.ok(Number(call.url.searchParams.get('expires_at')) > Date.now() / 1000);
    assert.equal(call.url.searchParams.get('public_id'), `portal/test/${purpose}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa${mimeType === 'application/pdf' ? '.pdf' : ''}`);
    assert.equal(call.options.headers['Accept-Encoding'], 'identity');
    assert.equal(call.destroy.mock.callCount(), 1);
  }
});

test('invalid stored metadata never signs or requests a file', async (t) => {
  const calls = readProvider(t);
  const sign = t.mock.method(client.utils, 'private_download_url');
  for (const metadata of [
    null, {}, { ...fileMetadata(), storageKey: 'https://untrusted.example/file' },
    { ...fileMetadata(), storageKey: fileMetadata().storageKey.replace(':test:', ':production:') },
    { ...fileMetadata(), storageKey: fileMetadata().storageKey.replace(':v1:', ':v2:') },
    { ...fileMetadata(), storageKey: fileMetadata().storageKey + '/extra' },
    { ...fileMetadata(), storageKey: fileMetadata().storageKey.replace('profilePhoto', 'repair') },
    { ...fileMetadata(), storageKey: fileMetadata().storageKey.replace('4aaa', '7aaa') },
    { ...fileMetadata(), sizeBytes: 0 }, { ...fileMetadata(), sizeBytes: 2 ** 22 },
    { ...fileMetadata(), sizeBytes: '68' }, { ...fileMetadata(), sizeBytes: 1.5 },
    { ...fileMetadata(), mimeType: 'application/pdf' }, { ...fileMetadata(), extra: 'untrusted' },
  ]) await assert.rejects(openPrivateFile(metadata), (error) => error.statusCode === 500);
  assert.equal(sign.mock.callCount(), 0);
  assert.equal(calls.length, 0);
});

test('reader refuses unconfigured storage and unsafe SDK-generated destinations', async (t) => {
  const calls = readProvider(t);
  const secret = env.CLOUDINARY_API_SECRET;
  env.CLOUDINARY_API_SECRET = undefined;
  try { await assert.rejects(openPrivateFile(fileMetadata()), (error) => error.statusCode === 503); }
  finally { env.CLOUDINARY_API_SECRET = secret; }
  let destination;
  t.mock.method(client.utils, 'private_download_url', () => destination);
  for (destination of ['http://api.cloudinary.com/file', 'https://untrusted.example/file', 'https://api.cloudinary.com/other', 'https://user:password@api.cloudinary.com/file']) {
    await assert.rejects(openPrivateFile(fileMetadata()), (error) => error.statusCode === 502 && !error.message.includes(destination));
  }
  assert.equal(calls.length, 0);
});

test('missing objects, redirects, provider permission failures and inconsistent headers fail safely', async (t) => {
  const settings = { holdBody: true };
  const calls = readProvider(t, settings);
  for (const [status, headers, expected] of [
    [404, {}, 404], [401, {}, 502], [403, {}, 502], [302, { location: 'https://private.example' }, 502], [500, {}, 502], [206, {}, 502],
    [200, { 'content-type': 'text/html' }, 502], [200, { 'content-type': undefined }, 502],
    [200, { 'content-length': 'invalid' }, 502], [200, { 'content-length': String(png.length + 1) }, 502],
    [200, { 'content-encoding': 'gzip' }, 502],
  ]) {
    settings.status = status; settings.headers = headers;
    await assert.rejects(openPrivateFile(fileMetadata()), (error) => error.statusCode === expected);
    assert.equal(calls.at(-1).destroy.mock.callCount(), 1);
    assert.equal(calls.at(-1).source.destroyed, true);
  }
});

test('chunked reads check actual bytes and reject short or oversized bodies', async (t) => {
  const settings = { body: png };
  readProvider(t, settings);
  assert.deepEqual(await readBytes((await openPrivateFile(fileMetadata())).stream), png);
  for (const body of [png.subarray(0, -1), Buffer.concat([png, Buffer.from('extra')])]) {
    settings.body = body;
    const result = await openPrivateFile(fileMetadata());
    await assert.rejects(readBytes(result.stream), (error) => error.statusCode === 502);
  }
});

test('connection errors and body failures are sanitized and close owned resources', async (t) => {
  const settings = { holdHeaders: true, holdBody: true };
  const calls = readProvider(t, settings);
  const opening = openPrivateFile(fileMetadata());
  calls[0].request.emit('error', new Error('fictional-secret https://private.example'));
  await assert.rejects(opening, (error) => error.statusCode === 502 && !error.message.includes('private.example'));
  settings.holdHeaders = false;
  const opened = await openPrivateFile(fileMetadata());
  const reading = readBytes(opened.stream);
  calls[1].source.destroy(new Error('private provider details'));
  await assert.rejects(reading, (error) => error.statusCode === 502 && !error.message.includes('provider details'));
  assert.equal(calls[1].destroy.mock.callCount(), 1);
});

test('reader deadline covers both headers and an opened body stream', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settings = { holdHeaders: true, holdBody: true };
  const calls = readProvider(t, settings);
  const opening = openPrivateFile(fileMetadata());
  const rejected = assert.rejects(opening, (error) => error.statusCode === 504);
  t.mock.timers.tick(15000);
  await rejected;
  settings.holdHeaders = false;
  const opened = await openPrivateFile(fileMetadata());
  const reading = assert.rejects(readBytes(opened.stream), (error) => error.statusCode === 504);
  t.mock.timers.tick(15000);
  await reading;
  assert.ok(calls.every((call) => call.destroy.mock.callCount() === 1));
});

test('reader cancellation before/during opening and after headers releases resources', async (t) => {
  const settings = { holdHeaders: true, holdBody: true };
  const calls = readProvider(t, settings);
  await assert.rejects(openPrivateFile(fileMetadata(), { signal: AbortSignal.abort() }), (error) => error.statusCode === 400);
  assert.equal(calls.length, 0);
  const first = new AbortController();
  const opening = openPrivateFile(fileMetadata(), { signal: first.signal });
  first.abort();
  await assert.rejects(opening, (error) => error.statusCode === 400);
  settings.holdHeaders = false;
  const second = new AbortController();
  const opened = await openPrivateFile(fileMetadata(), { signal: second.signal });
  const reading = assert.rejects(readBytes(opened.stream), (error) => error.statusCode === 400);
  second.abort();
  await reading;
  assert.ok(calls.every((call) => call.destroy.mock.callCount() === 1));
});

test('destroying an unused reader stream cancels its upstream request', async (t) => {
  const calls = readProvider(t, { holdBody: true });
  const opened = await openPrivateFile(fileMetadata());
  const closed = once(opened.stream, 'close');
  opened.stream.destroy();
  await closed;
  assert.equal(calls[0].source.destroyed, true);
  assert.equal(calls[0].request.destroyed, true);
  assert.equal(calls[0].destroy.mock.callCount(), 1);
});

// Controller recipe only: no production profile/Payslip route is mounted.
async function fileServer(t, metadata, { actor = 'owner', owner = 'owner' } = {}) {
  const app = express();
  app.get('/file', async (req, res, next) => {
    if (!actor) return next(new AppError('Authentication required', 401));
    if (metadata.mimeType === 'application/pdf' && actor !== owner && actor !== 'admin') return next(new AppError('File not found', 404));
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    try {
      const file = await openPrivateFile(metadata, { signal: abort.signal });
      if (file.stream.errored) throw file.stream.errored;
      const image = file.mimeType !== 'application/pdf';
      const name = image ? (file.mimeType === 'image/jpeg' ? 'profile.jpg' : 'profile.png') : 'payslip.pdf';
      res.set({ 'Content-Type': file.mimeType, 'Content-Length': String(file.sizeBytes), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `${image ? 'inline' : 'attachment'}; filename="${name}"` });
      file.stream.once('error', (error) => {
        if (res.destroyed) return;
        if (!res.headersSent) for (const name of ['Content-Type', 'Content-Length', 'Content-Disposition']) res.removeHeader(name);
        next(error);
      });
      file.stream.pipe(res);
    } catch (error) { if (!res.destroyed) next(error); }
  });
  app.use(errorHandler);
  // Model Express's final handling after headers; do not append JSON to bytes.
  app.use((error, req, res, next) => { if (res.headersSent) res.destroy(); else next(error); });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}/file`;
}

test('controller recipe delivers safe image/PDF headers and never forwards provider secrets', async (t) => {
  const settings = {};
  readProvider(t, settings);
  for (const [buffer, purpose, mimeType] of [[png, 'profilePhoto', 'image/png'], [pdf, 'payslip', 'application/pdf']]) {
    settings.body = buffer;
    settings.headers = { 'content-type': mimeType, 'set-cookie': 'private-provider-cookie', location: 'https://private.example' };
    const url = await fileServer(t, fileMetadata(buffer, purpose, mimeType));
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(response.headers.get('location'), null);
    assert.match(response.headers.get('content-disposition'), new RegExp(`^${purpose === 'payslip' ? 'attachment' : 'inline'};`));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), buffer);
  }
});

test('controller recipe rejects access before provider calls and preserves pre-header JSON errors', async (t) => {
  const settings = { status: 404, holdBody: true };
  const calls = readProvider(t, settings);
  for (const [actor, status] of [[null, 401], ['colleague', 404]]) {
    const response = await fetch(await fileServer(t, fileMetadata(pdf, 'payslip', 'application/pdf'), { actor }));
    assert.equal(response.status, status);
  }
  assert.equal(calls.length, 0);
  const response = await fetch(await fileServer(t, fileMetadata()));
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { success: false, message: 'File is unavailable' });
});

test('controller recipe closes mid-transfer failures instead of appending a JSON response', async (t) => {
  const calls = readProvider(t, { holdBody: true });
  const url = await fileServer(t, fileMetadata());
  const pending = fetch(url);
  for (let i = 0; calls.length === 0 && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls.length, 1);
  calls[0].source.write(png.subarray(0, 8));
  const response = await pending;
  assert.equal(response.status, 200);
  calls[0].source.destroy(new Error('private upstream failure'));
  await assert.rejects(response.arrayBuffer());
  assert.equal(calls[0].destroy.mock.callCount(), 1);
});

test('controller recipe reports a pre-byte stream failure as JSON with no stale file length', async (t) => {
  readProvider(t, { body: Buffer.concat([png, Buffer.from('extra')]) });
  const response = await fetch(await fileServer(t, fileMetadata()));
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('content-disposition'), null);
  assert.deepEqual(await response.json(), { success: false, message: 'File storage returned inconsistent content' });
});

test('browser disconnect cancels the controller recipe upstream read', async (t) => {
  const calls = readProvider(t, { holdBody: true });
  const url = await fileServer(t, fileMetadata());
  const abort = new AbortController();
  const pending = fetch(url, { signal: abort.signal }).catch((error) => error);
  for (let i = 0; calls.length === 0 && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls.length, 1);
  abort.abort();
  assert.equal((await pending).name, 'AbortError');
  for (let i = 0; !calls[0].source.destroyed && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls[0].source.destroyed, true);
  assert.equal(calls[0].destroy.mock.callCount(), 1);
});

function deletionProvider(t, action = (call) => call.callback(null, { result: 'ok' })) {
  const calls = [];
  const warnings = t.mock.method(console, 'warn', () => {});
  t.mock.method(client.uploader, 'destroy', (publicId, options, callback) => {
    const call = { publicId, options, callback };
    call.destroy = t.mock.method(options.agent, 'destroy');
    calls.push(call);
    queueMicrotask(() => action(call));
  });
  return { calls, warnings };
}

test('private deletion targets only the validated authenticated object and accepts already-absent results', async (t) => {
  const { calls } = deletionProvider(t, (call) => call.callback(null, { result: calls.length === 7 ? 'not found' : 'ok' }));
  for (const metadata of [fileMetadata(), fileMetadata(jpeg, 'profilePhoto', 'image/jpeg'), fileMetadata(pdf, 'payslip', 'application/pdf'), fileMetadata(png, 'leaveAttachment'), fileMetadata(pdf, 'leaveAttachment', 'application/pdf'), fileMetadata(jpeg, 'assetRequestPhoto', 'image/jpeg')]) {
    assert.deepEqual(await deletePrivateFile(metadata), { deleted: true });
    const call = calls.at(-1);
    const raw = metadata.mimeType === 'application/pdf';
    assert.equal(call.publicId, `portal/test/${metadata.storageKey.split(':')[3]}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa${raw ? '.pdf' : ''}`);
    assert.equal(call.options.resource_type, raw ? 'raw' : 'image');
    assert.equal(call.options.type, 'authenticated');
    assert.equal(call.options.invalidate, true);
    assert.equal(call.options.timeout, 15000);
    assert.equal(call.options.disable_promises, true);
    assert.equal(call.destroy.mock.callCount(), 1);
  }
  assert.deepEqual(await deletePrivateFile(fileMetadata()), { deleted: false });
});

test('deletion rejects malformed or cross-environment metadata, cancellation and absent configuration before calls', async (t) => {
  const { calls } = deletionProvider(t);
  for (const metadata of [null, {}, { ...fileMetadata(), storageKey: 'portal/test/*' }, { ...fileMetadata(), storageKey: fileMetadata().storageKey.replace(':test:', ':production:') }, { ...fileMetadata(), mimeType: 'application/pdf' }, { ...fileMetadata(), sizeBytes: 0 }]) {
    await assert.rejects(deletePrivateFile(metadata), (error) => error.statusCode === 500);
  }
  await assert.rejects(deletePrivateFile(fileMetadata(), { signal: AbortSignal.abort() }), (error) => error.statusCode === 400);
  const secret = env.CLOUDINARY_API_SECRET;
  env.CLOUDINARY_API_SECRET = undefined;
  try { await assert.rejects(deletePrivateFile(fileMetadata()), (error) => error.statusCode === 503); }
  finally { env.CLOUDINARY_API_SECRET = secret; }
  assert.equal(calls.length, 0);
});

test('unknown deletion responses and provider errors cannot report success or leak details', async (t) => {
  let result;
  const { calls, warnings } = deletionProvider(t, (call) => call.callback(null, result));
  for (result of [null, {}, { result: 'pending' }, { result: 'error', message: 'fictional-secret' }]) {
    await assert.rejects(deletePrivateFile(fileMetadata()), (error) => error.statusCode === 502 && !error.message.includes('fictional-secret'));
  }
  assert.equal(calls.length, 4);
  assert.equal(warnings.mock.callCount(), 4);
  assert.ok(!JSON.stringify(warnings.mock.calls).includes('fictional-secret'));
});

test('deletion SDK failures and logging failure preserve the original safe error', async (t) => {
  const { calls, warnings } = deletionProvider(t, (call) => call.callback({ message: 'fictional-secret https://private.example', http_code: 403 }));
  warnings.mock.mockImplementation(() => { throw new Error('logger unavailable'); });
  await assert.rejects(deletePrivateFile(fileMetadata()), (error) => error.statusCode === 502 && error.message === 'File storage deletion failed');
  assert.equal(calls[0].destroy.mock.callCount(), 1);
  t.mock.method(client.uploader, 'destroy', () => { throw new Error('fictional-secret'); });
  await assert.rejects(deletePrivateFile(fileMetadata()), (error) => error.statusCode === 502);
});

test('deletion cancellation and absolute timeout close resources and ignore late callbacks', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { calls } = deletionProvider(t, () => {});
  const abort = new AbortController();
  const cancelled = deletePrivateFile(fileMetadata(), { signal: abort.signal });
  abort.abort();
  await assert.rejects(cancelled, (error) => error.statusCode === 400);
  const timed = deletePrivateFile(fileMetadata());
  const rejected = assert.rejects(timed, (error) => error.statusCode === 504);
  t.mock.timers.tick(15000);
  await rejected;
  for (const call of calls) {
    call.callback(null, { result: 'ok' });
    assert.equal(call.destroy.mock.callCount(), 1);
  }
});

test('SDK deletion timeout is an uncertain 504 with no automatic retry', async (t) => {
  const { calls } = deletionProvider(t, (call) => call.callback({ name: 'TimeoutError', http_code: 499, message: 'private details' }));
  await assert.rejects(deletePrivateFile(fileMetadata()), (error) => error.statusCode === 504);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].destroy.mock.callCount(), 1);
});

// Test-only module recipe: no Employee code, public replacement helper or real
// MongoDB operations. The module must establish eligibility and never reuse keys.
async function changeReferenceRecipe({ previous, upload, remove = false, save, readBack, cleanup, record }) {
  const candidate = remove ? null : await upload();
  const result = { status: null, cleanupPending: [], cleanupRecorded: true };
  const defer = async (file, stage) => {
    if (!file) return;
    result.cleanupPending.push({ metadata: file, stage });
    try { await record({ metadata: file, stage }); }
    catch { result.cleanupRecorded = false; }
  };
  const clean = async (file, stage) => {
    if (!file) return;
    try { await cleanup(file); }
    catch { await defer(file, stage); }
  };
  let saved;
  try { saved = await save(previous, candidate); }
  catch {
    // Seeing old/null/another value does NOT prove an uncertain write failed:
    // it may still commit later. Only positive candidate confirmation proceeds.
    try { saved = candidate && (await readBack())?.storageKey === candidate.storageKey; }
    catch { saved = false; }
    if (!saved) {
      result.status = 'unknown';
      await defer(previous, 'commit-unknown');
      await defer(candidate, 'commit-unknown');
      return result;
    }
  }
  if (!saved) {
    result.status = 'conflict';
    await clean(candidate, 'unused-candidate');
    return result;
  }
  result.status = 'saved';
  await clean(previous, remove ? 'removed-reference' : 'superseded-reference');
  return result;
}

const candidateB = () => ({ ...fileMetadata(), storageKey: fileMetadata().storageKey.replace('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb') });
const candidateC = () => ({ ...fileMetadata(), storageKey: fileMetadata().storageKey.replace('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc') });

function referenceFixture(previous = fileMetadata()) {
  const state = { current: previous, active: true, objects: new Set(previous ? [previous.storageKey] : []), deletes: [], records: [] };
  const key = (file) => file?.storageKey ?? null;
  const operations = {
    previous,
    async upload() { const file = candidateB(); state.objects.add(file.storageKey); return file; },
    async save(expected, next) {
      if (!state.active || key(state.current) !== key(expected)) return false;
      state.current = next;
      return true;
    },
    async readBack() { return state.current; },
    async cleanup(file) {
      state.deletes.push(file.storageKey);
      assert.notEqual(key(state.current), file.storageKey, 'Recipe must never attempt deleting the current object');
      state.objects.delete(file.storageKey);
    },
    async record(entry) { state.records.push(entry); },
  };
  return { state, operations };
}

test('replacement recipe saves a fresh reference before removing old bytes and supports an initial null', async () => {
  for (const previous of [fileMetadata(), null]) {
    const { state, operations } = referenceFixture(previous);
    const result = await changeReferenceRecipe(operations);
    assert.equal(result.status, 'saved');
    assert.equal(state.current.storageKey, candidateB().storageKey);
    assert.deepEqual([...state.objects], [candidateB().storageKey]);
    assert.deepEqual(state.deletes, previous ? [previous.storageKey] : []);
  }
});

test('upload failure and a confirmed failed/ineligible save preserve the old reference and object', async () => {
  const { state, operations } = referenceFixture();
  await assert.rejects(changeReferenceRecipe({ ...operations, upload: async () => { throw new Error('Upload failed'); } }));
  assert.equal(state.current.storageKey, fileMetadata().storageKey);
  assert.equal(state.deletes.length, 0);
  state.active = false;
  const result = await changeReferenceRecipe(operations);
  assert.equal(result.status, 'conflict');
  assert.deepEqual(state.deletes, [candidateB().storageKey]);
  assert.deepEqual([...state.objects], [fileMetadata().storageKey]);
});

test('uncertain save with old/null/other reference or failed read-back never deletes a candidate that may commit later', async () => {
  for (const observed of [fileMetadata(), null, candidateC(), 'unavailable']) {
    const { state, operations } = referenceFixture();
    const result = await changeReferenceRecipe({ ...operations,
      save: async () => { throw new Error('Commit outcome unknown'); },
      readBack: async () => { if (observed === 'unavailable') throw new Error('Read unavailable'); return observed; },
    });
    assert.equal(result.status, 'unknown');
    assert.equal(state.deletes.length, 0);
    assert.ok(state.objects.has(candidateB().storageKey));
    assert.ok(state.objects.has(fileMetadata().storageKey));
    assert.equal(state.records.length, 2);
    // A still-pending operation can commit after that inconclusive read-back.
    state.current = candidateB();
    assert.ok(state.objects.has(state.current.storageKey));
  }
});

test('positive read-back after an uncertain save preserves the candidate and cleans only the old reference', async () => {
  const { state, operations } = referenceFixture();
  const result = await changeReferenceRecipe({ ...operations, save: async (previous, next) => {
    await operations.save(previous, next);
    throw new Error('Reply lost after commit');
  } });
  assert.equal(result.status, 'saved');
  assert.deepEqual(state.deletes, [fileMetadata().storageKey]);
  assert.deepEqual([...state.objects], [candidateB().storageKey]);
});

test('competing replacement recipes leave only the winner current and delete only their own eligible objects', async () => {
  const { state, operations } = referenceFixture();
  const results = await Promise.all([
    changeReferenceRecipe(operations),
    changeReferenceRecipe({ ...operations, upload: async () => { const file = candidateC(); state.objects.add(file.storageKey); return file; } }),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), ['conflict', 'saved']);
  assert.deepEqual([...state.objects], [state.current.storageKey]);
  assert.ok(!state.deletes.includes(state.current.storageKey));
  assert.equal(state.deletes.length, 2);
});

test('saved replacement remains saved when cleanup and even cleanup recording fail', async () => {
  for (const recordingFails of [false, true]) {
    const { state, operations } = referenceFixture();
    const result = await changeReferenceRecipe({ ...operations,
      cleanup: async () => { throw new Error('Provider unavailable'); },
      record: async (entry) => { if (recordingFails) throw new Error('Recorder unavailable'); await operations.record(entry); },
    });
    assert.equal(result.status, 'saved');
    assert.equal(state.current.storageKey, candidateB().storageKey);
    assert.equal(result.cleanupPending[0].metadata.storageKey, fileMetadata().storageKey);
    assert.equal(result.cleanupRecorded, !recordingFails);
    assert.ok(state.objects.has(fileMetadata().storageKey));
    assert.ok(state.objects.has(candidateB().storageKey));
  }
});

test('removal recipe clears before cleanup, rejects stale removal and defers unknown clears', async () => {
  const good = referenceFixture();
  assert.equal((await changeReferenceRecipe({ ...good.operations, remove: true })).status, 'saved');
  assert.equal(good.state.current, null);
  assert.deepEqual([...good.state.objects], []);
  assert.equal((await changeReferenceRecipe({ ...good.operations, previous: null, remove: true })).status, 'saved');
  assert.equal(good.state.deletes.length, 1);
  const stale = referenceFixture();
  stale.state.current = candidateC(); stale.state.objects.add(candidateC().storageKey);
  assert.equal((await changeReferenceRecipe({ ...stale.operations, remove: true })).status, 'conflict');
  assert.equal(stale.state.deletes.length, 0);
  assert.equal(stale.state.current.storageKey, candidateC().storageKey);
  const unknown = referenceFixture();
  assert.equal((await changeReferenceRecipe({ ...unknown.operations, remove: true, save: async () => { throw new Error('Unknown'); } })).status, 'unknown');
  assert.equal(unknown.state.deletes.length, 0);
});

test('manual cleanup retries recheck the current reference and stop when that check is unavailable', async () => {
  const { state, operations } = referenceFixture();
  const retry = async (file, { commitResolved = false, readCurrent = operations.readBack } = {}) => {
    if (!commitResolved) return 'deferred';
    const current = await readCurrent();
    if (current?.storageKey === file.storageKey) return 'deferred';
    await operations.cleanup(file);
    return 'cleaned';
  };
  assert.equal(await retry(candidateB()), 'deferred');
  assert.equal(await retry(fileMetadata(), { commitResolved: true }), 'deferred');
  await assert.rejects(retry(fileMetadata(), { commitResolved: true, readCurrent: async () => { throw new Error('Cannot confirm current reference'); } }));
  assert.equal(state.deletes.length, 0);
  state.current = candidateB(); state.objects.add(candidateB().storageKey);
  assert.equal(await retry(fileMetadata(), { commitResolved: true }), 'cleaned');
  assert.equal(await retry(fileMetadata(), { commitResolved: true }), 'cleaned');
  assert.equal(state.current.storageKey, candidateB().storageKey);
  assert.ok(state.objects.has(candidateB().storageKey));
});
