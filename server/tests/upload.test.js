import { withTestActor } from './helpers/auth.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { crc32 } from 'node:zlib';
import test, { before } from 'node:test';
import express from 'express';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { createSingleFileUpload } from '../src/middlewares/upload.js';
import { getFilePolicy, validateFile } from '../src/utils/fileValidation.js';
import { requireAdmin, requireTrustedOrigin, noStore } from '../src/middlewares/authenticate.js';
import { errorHandler } from '../src/middlewares/errorHandler.js';

const origin = 'http://localhost:5173';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
let jpeg;
let pdf;
before(async () => {
  jpeg = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#336699' } }).jpeg().toBuffer();
  const document = await PDFDocument.create();
  document.addPage([100, 100]);
  pdf = Buffer.from(await document.save({ useObjectStreams: false }));
});

function paddedPng(size) {
  const length = size - png.length - 12;
  const chunk = Buffer.alloc(length + 12);
  chunk.writeUInt32BE(length);
  chunk.write('tEXt', 4);
  chunk.write('note\0', 8);
  chunk.fill(97, 13, chunk.length - 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
}

function paddedPdf(size) {
  const eof = pdf.lastIndexOf('%%EOF');
  const comment = Buffer.from(`%${'a'.repeat(size - pdf.length - 2)}\n`);
  return Buffer.concat([pdf.subarray(0, eof), comment, pdf.subarray(eof)]);
}

async function serverFor(t, purpose = 'profilePhoto', { allowedFields = [], actor = { id: 'fictional', role: 'employee' }, admin = false, hold = false } = {}) {
  const app = express();
  const state = { calls: 0, responses: [] };
  app.post('/upload', noStore, withTestActor(() => actor), requireTrustedOrigin,
    ...(admin ? [requireAdmin] : []), createSingleFileUpload(purpose, { allowedFields }), (req, res) => {
      state.calls++;
      if (hold) { state.responses.push(res); return; }
      const { buffer, mimeType, sizeBytes } = req.uploadedFile;
      res.json({ mimeType, sizeBytes, body: req.body, bytesMatch: buffer.equals(req.file.buffer) });
    });
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  return { state, url: `http://127.0.0.1:${server.address().port}/upload` };
}

function form(bytes = png, name = 'photo.png', type = 'image/png', fields = []) {
  const data = new FormData();
  for (const [key, value] of fields) data.append(key, value);
  if (bytes !== null) data.append('file', new Blob([bytes], { type }), name);
  return data;
}

async function post(server, body, headers = {}) {
  const response = await fetch(server.url, { method: 'POST', body, headers: { Origin: origin, ...headers } });
  const data = await response.json();
  return { response, data };
}

test('content validation accepts decoded PNG/JPG/JPEG and parsed PDF with derived metadata', async () => {
  for (const [buffer, purpose, originalName, mimeType] of [
    [png, 'profilePhoto', 'photo.PNG', 'image/png'],
    [jpeg, 'profilePhoto', 'photo.jpg', 'image/jpeg'],
    [jpeg, 'profilePhoto', 'photo.JPEG', 'image/jpeg'],
    [pdf, 'payslip', 'payslip.pdf', 'application/pdf'],
    [png, 'leaveAttachment', 'proof.png', 'image/png'],
    [jpeg, 'leaveAttachment', 'proof.jpeg', 'image/jpeg'],
    [pdf, 'leaveAttachment', 'proof.pdf', 'application/pdf'],
    [jpeg, 'assetRequestPhoto', 'repair.jpg', 'image/jpeg'],
  ]) {
    const result = await validateFile({ buffer, purpose, originalName, mimeType });
    assert.equal(result.buffer, buffer);
    assert.equal(result.mimeType, mimeType);
    assert.equal(result.sizeBytes, buffer.length);
  }
});

test('exact byte limits are accepted by content validation; one extra byte is denied', async () => {
  for (const [purpose, make] of [['profilePhoto', paddedPng], ['payslip', paddedPdf], ['leaveAttachment', paddedPng], ['leaveAttachment', paddedPdf], ['assetRequestPhoto', paddedPng]]) {
    const max = getFilePolicy(purpose).maxBytes;
    const buffer = make(max);
    assert.equal(buffer.length, max);
    assert.equal((await validateFile({ buffer, purpose })).sizeBytes, max);
    await assert.rejects(validateFile({ buffer: Buffer.concat([buffer, Buffer.from(' ')]), purpose }), (error) => error.statusCode === 413);
  }
});

test('rejects missing bytes, spoofed headers, renamed files and unsupported purposes/types', async () => {
  for (const input of [
    { buffer: null }, { buffer: Buffer.alloc(0) }, { buffer: Buffer.from('<svg></svg>') },
    { buffer: png, originalName: 'photo.jpg', mimeType: 'image/jpeg' },
    { buffer: png, originalName: 'photo.exe' }, { buffer: png, originalName: 'photo\0.png' },
    { buffer: png, mimeType: 'application/octet-stream' }, { buffer: pdf },
  ]) await assert.rejects(validateFile({ purpose: 'profilePhoto', ...input }), (error) => error.statusCode === 400);
  for (const purpose of ['repair', '__proto__', 'constructor', ['profilePhoto'], { toString: () => 'payslip' }]) {
    await assert.rejects(validateFile({ buffer: png, purpose }), (error) => error.statusCode === 500);
  }
});

test('rejects corrupt/truncated images and fake/incomplete PDFs beyond their signatures', async () => {
  const corrupt = Buffer.from(png);
  corrupt[corrupt.length - 20] ^= 1;
  for (const [buffer, purpose] of [
    [corrupt, 'profilePhoto'], [png.subarray(0, 35), 'profilePhoto'], [jpeg.subarray(0, 30), 'profilePhoto'],
    [Buffer.from('%PDF-1.7\nnot a document\n%%EOF'), 'payslip'], [pdf.subarray(0, -15), 'payslip'],
  ]) await assert.rejects(validateFile({ buffer, purpose }), (error) => error.statusCode === 400);
});

test('image decompression pixel budget and cancellation reject without accepting a file', async () => {
  const huge = await sharp({ create: { width: 4100, height: 4100, channels: 3, background: '#000' } }).png().toBuffer();
  await assert.rejects(validateFile({ buffer: huge, purpose: 'profilePhoto' }), (error) => error.statusCode === 400);
  await assert.rejects(validateFile({ buffer: png, purpose: 'profilePhoto' }, { signal: AbortSignal.abort() }), (error) => error.statusCode === 400);
});

test('multipart middleware receives a single valid file and only explicitly allowed text fields', async (t) => {
  const server = await serverFor(t, 'payslip', { allowedFields: ['employeeId'], admin: true, actor: { id: 'admin', role: 'admin' } });
  const { response, data } = await post(server, form(pdf, 'salary.pdf', 'application/pdf', [['employeeId', 'fictional']]));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(data, { mimeType: 'application/pdf', sizeBytes: pdf.length, body: { employeeId: 'fictional' }, bytesMatch: true });
});

test('multipart reception accepts exactly 2 MB and 5 MB; over-limit uploads never reach the consumer', async (t) => {
  for (const [purpose, make, name, type] of [['profilePhoto', paddedPng, 'image.png', 'image/png'], ['payslip', paddedPdf, 'salary.pdf', 'application/pdf']]) {
    const server = await serverFor(t, purpose);
    const bytes = make(getFilePolicy(purpose).maxBytes);
    assert.equal((await post(server, form(bytes, name, type))).response.status, 200);
    assert.equal((await post(server, form(Buffer.concat([bytes, Buffer.from(' ')]), name, type))).response.status, 413);
    assert.equal((await post(server, form(Buffer.concat([bytes, Buffer.alloc(200)]), name, type))).response.status, 413);
    assert.equal(server.state.calls, 1);
  }
});

test('multipart rejects missing/extra/wrong file fields, mismatches, repeated/unknown/oversize text fields', async (t) => {
  const server = await serverFor(t, 'profilePhoto', { allowedFields: ['label'] });
  const second = form(); second.append('file', new Blob([png], { type: 'image/png' }), 'second.png');
  const wrong = new FormData(); wrong.append('photo', new Blob([png], { type: 'image/png' }), 'photo.png');
  for (const data of [
    form(null), second, wrong, form(png, 'renamed.jpg', 'image/jpeg'), form(Buffer.alloc(0)),
    form(png, 'image.png', 'image/png', [['unexpected', 'value']]),
    form(png, 'image.png', 'image/png', [['label', 'a'], ['label', 'b']]),
    form(png, 'image.png', 'image/png', [['label', 'a'.repeat(1025)]]),
  ]) assert.equal((await post(server, data)).response.status, 400);
  assert.equal(server.state.calls, 0);
});

test('JSON/base64 bodies and malformed multipart fail as 400 without invoking the consumer', async (t) => {
  const server = await serverFor(t);
  assert.equal((await post(server, JSON.stringify({ file: png.toString('base64') }), { 'Content-Type': 'application/json' })).response.status, 400);
  assert.equal((await post(server, 'broken', { 'Content-Type': 'multipart/form-data' })).response.status, 400);
  assert.equal((await post(server, '--broken\r\n', { 'Content-Type': 'multipart/form-data; boundary=broken' })).response.status, 400);
  assert.equal(server.state.calls, 0);
});

test('authentication, Admin rights and trusted origin reject before multipart parsing', async (t) => {
  for (const [options, headers, status] of [
    [{ actor: null }, {}, 401], [{ admin: true }, {}, 403], [{}, { Origin: 'https://untrusted.example' }, 403],
  ]) {
    const server = await serverFor(t, 'profilePhoto', options);
    const result = await post(server, 'malformed', { 'Content-Type': 'multipart/form-data', ...headers });
    assert.equal(result.response.status, status);
    assert.equal(server.state.calls, 0);
  }
});

test('upload attempt limit returns safe 429 responses', async (t) => {
  const server = await serverFor(t);
  for (let index = 0; index < 20; index++) assert.equal((await post(server, form(null))).response.status, 400);
  assert.equal((await post(server, form(null))).response.status, 429);
});

test('shared upload slots remain bounded until downstream responses finish and are reusable', async (t) => {
  const server = await serverFor(t, 'profilePhoto', { hold: true });
  const started = [post(server, form()), post(server, form())];
  for (let attempt = 0; server.state.calls < 2 && attempt < 200; attempt++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(server.state.calls, 2);
  assert.equal((await post(server, form())).response.status, 503);
  for (const response of server.state.responses) response.json({ done: true });
  await Promise.all(started);
  const next = await serverFor(t);
  assert.equal((await post(next, form())).response.status, 200);
});

test('a disconnected upload releases its slot without requiring the downstream response', async (t) => {
  const server = await serverFor(t, 'profilePhoto', { hold: true });
  const abort = new AbortController();
  const first = fetch(server.url, { method: 'POST', body: form(), headers: { Origin: origin }, signal: abort.signal }).catch((error) => error);
  const second = post(server, form());
  for (let attempt = 0; server.state.calls < 2 && attempt < 200; attempt++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(server.state.calls, 2);
  abort.abort();
  assert.equal((await first).name, 'AbortError');
  for (let attempt = 0; !server.state.responses.some((response) => response.destroyed) && attempt < 100; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(server.state.responses.some((response) => response.destroyed));
  const next = await serverFor(t);
  assert.equal((await post(next, form())).response.status, 200);
  for (const response of server.state.responses) if (!response.destroyed) response.json({ done: true });
  await second;
});
