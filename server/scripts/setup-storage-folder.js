import { env } from '../src/config/env.js';
import { storageFolder } from '../src/config/storage.js';

// One-time setup only. These administrative credentials are not used by the app.
// Creates/grants access only to the configured portal environment folder.
const setupKey = process.env.CLOUDINARY_SETUP_API_KEY?.trim();
const setupSecret = process.env.CLOUDINARY_SETUP_API_SECRET?.trim();
if (!process.argv.includes('--grant-folder-access') || !setupKey || !setupSecret) {
  console.error('Set temporary CLOUDINARY_SETUP_API_KEY and CLOUDINARY_SETUP_API_SECRET, then pass --grant-folder-access.');
  process.exit(1);
}
if (!env.CLOUDINARY_API_KEY || setupKey === env.CLOUDINARY_API_KEY) {
  console.error('Use a separate administrative setup key; keep the application key restricted.');
  process.exit(1);
}

async function request(path, method = 'GET', body) {
  const response = await fetch(`https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${setupKey}:${setupSecret}`).toString('base64')}`,
      'Content-Type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Setup request failed (HTTP ${response.status})`);
  }
  return response.json();
}

let step = 'find-folder';
try {
  // Inspect only portal's direct children; do not list unrelated application data.
  async function findFolder() {
    const response = await fetch(`https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/folders/portal?max_results=500`, {
      headers: { Authorization: `Basic ${Buffer.from(`${setupKey}:${setupSecret}`).toString('base64')}` },
      signal: AbortSignal.timeout(15000), redirect: 'error',
    });
    if (response.status === 404) { await response.body?.cancel(); return null; }
    if (!response.ok) { await response.body?.cancel(); throw new Error('Folder lookup failed'); }
    const result = await response.json();
    return result.folders?.find((folder) => folder.path === storageFolder);
  }
  let folder = await findFolder();
  if (!folder) {
    step = 'create-folder';
    await request(`folders/${storageFolder}`, 'POST');
    folder = await findFolder();
  }
  if (!folder?.external_id) throw new Error('Folder identifier unavailable');
  step = 'grant-folder-role';
  // Manager is the smallest standard folder role that includes file deletion.
  // This is folder-scoped, not a product-environment Master Admin grant.
  await request(`folder_operations/invite/${encodeURIComponent(folder.external_id)}`, 'POST', {
    principal: { id: env.CLOUDINARY_API_KEY, type: 'apiKey' },
    operation: 'add', roles: ['cld::role::folder::manager'],
  });
  console.log(`Folder access granted for ${storageFolder}. Remove the temporary setup credentials now.`);
} catch (error) {
  // Do not echo SDK/network errors: they can contain authenticated URLs.
  console.error(`Storage folder setup failed at ${step} (${error.name ?? 'Error'}). No global role was changed.`);
  process.exitCode = 1;
}
