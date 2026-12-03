import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getStorageClient, storageFolder } from '../src/config/storage.js';
import { uploadPrivateFile } from '../src/utils/fileStorage.js';
import sharp from 'sharp';

// Explicit opt-in: two fictional files, or three with --use-upload-helper.
// The probe never deletes files,
// never connects to MongoDB, and never prints credentials or signed URLs.
if (!process.argv.includes('--upload-test-files')) {
  console.error('Pass --upload-test-files to create a fictional PNG and PDF in Cloudinary.');
  process.exit(1);
}

const requestedRun = process.argv.find((argument) => argument.startsWith('--run-id='))?.slice(9);
const useHelper = process.argv.includes('--use-upload-helper');
if (useHelper && requestedRun) {
  console.error('Helper verification generates fresh IDs; --run-id is only for the original setup probe.');
  process.exit(1);
}
if (requestedRun && !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(requestedRun)) {
  console.error('Invalid proof run ID.');
  process.exit(1);
}
// Reuse a known fictional run after a failed check, without overwriting files.
const runId = requestedRun ?? randomUUID();
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');

// Minimal fictional PDF, with calculated byte offsets rather than a real payslip.
function fictionalPdf() {
  const content = 'BT /F1 12 Tf 20 50 Td (Fictional HRMS storage check) Tj ET\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 6\n0000000000 65535 f \n`;
  pdf += offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

async function read(url, expectedBytes) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10000), redirect: 'error' });
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > expectedBytes + 8192) throw new Error('Unexpected provider response size');
      chunks.push(chunk);
    }
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    throw error;
  }
  return { status: response.status, mimeType: response.headers.get('content-type')?.split(';')[0], bytes: Buffer.concat(chunks) };
}

const report = { runId, mode: useHelper ? 'upload-helper' : 'provider-setup', folder: storageFolder, files: [], passed: false };
let step = 'configuration';
try {
  const client = getStorageClient();
  const files = [
    { purpose: 'profilePhoto', resourceType: 'image', format: 'png', mimeType: 'image/png', bytes: png },
    { purpose: 'payslip', resourceType: 'raw', format: 'pdf', mimeType: 'application/pdf', bytes: fictionalPdf() },
  ];
  if (useHelper) files.push({
    purpose: 'profilePhoto', resourceType: 'image', format: 'jpg', mimeType: 'image/jpeg',
    bytes: await sharp({ create: { width: 2, height: 2, channels: 3, background: '#336699' } }).jpeg().toBuffer(),
  });
  for (const file of files) {
    step = `${file.purpose}:upload`;
    let publicId;
    let evidence;
    if (useHelper) {
      const metadata = await uploadPrivateFile({ buffer: file.bytes, purpose: file.purpose });
      const parts = metadata.storageKey.split(':');
      assert.equal(parts.length, 5);
      assert.equal(parts.slice(0, 2).join(':'), 'cld:v1');
      assert.equal(parts[3], file.purpose);
      assert.equal(metadata.mimeType, file.mimeType);
      assert.equal(metadata.sizeBytes, file.bytes.length);
      publicId = `${storageFolder}/${file.purpose}/${parts[4]}${file.resourceType === 'raw' ? '.pdf' : ''}`;
      evidence = { purpose: file.purpose, publicId, resourceType: file.resourceType, deliveryType: 'authenticated', metadataVerified: true };
    } else {
      publicId = `${storageFolder}/${file.purpose}/proof-${runId}${file.resourceType === 'raw' ? '.pdf' : ''}`;
      const uploaded = await client.uploader.upload(`data:${file.mimeType};base64,${file.bytes.toString('base64')}`, {
        resource_type: file.resourceType, type: 'authenticated', public_id: publicId,
        asset_folder: `${storageFolder}/${file.purpose}`, overwrite: false, timeout: 15000,
      });
      evidence = { purpose: file.purpose, publicId: uploaded.public_id, resourceType: uploaded.resource_type, deliveryType: uploaded.type };
      assert.equal(uploaded.public_id, publicId);
      assert.equal(uploaded.type, 'authenticated');
      assert.equal(uploaded.resource_type, file.resourceType);
    }
    report.files.push(evidence);
    step = `${file.purpose}:protected-read`;
    const signed = client.utils.private_download_url(publicId, file.format, {
      resource_type: file.resourceType, type: 'authenticated',
      expires_at: Math.floor(Date.now() / 1000) + 60,
    });
    const result = await read(signed, file.bytes.length);
    evidence.readResponse = { status: result.status, mimeType: result.mimeType, bytesMatch: result.bytes.equals(file.bytes) };
    assert.equal(result.status, 200);
    assert.equal(result.mimeType, file.mimeType);
    assert.deepEqual(result.bytes, file.bytes);
    evidence.protectedRead = 'passed';
    step = `${file.purpose}:unsigned-read`;
    for (const type of ['authenticated', 'upload']) {
      const unsigned = client.url(publicId, {
        resource_type: file.resourceType, type, secure: true, sign_url: false,
        ...(file.resourceType === 'image' ? { format: file.format } : {}),
      });
      const denied = await read(unsigned, file.bytes.length);
      assert.ok([401, 403, 404].includes(denied.status));
    }
    if (file.resourceType === 'image') {
      const transformed = client.url(publicId, { resource_type: 'image', type: 'authenticated', secure: true, sign_url: false, width: 2, format: 'png' });
      const denied = await read(transformed, file.bytes.length);
      assert.ok([401, 403, 404].includes(denied.status));
    }
    evidence.unsignedAccess = 'denied';
  }
  report.passed = true;
} catch (error) {
  // Error messages from SDKs/fetch/assertions may contain URLs or credentials.
  report.failure = { step, type: error.name ?? 'ProviderError', httpCode: error.http_code ?? null, networkCode: error.cause?.code ?? error.code ?? null };
  process.exitCode = 1;
}
console.log(JSON.stringify(report, null, 2));
