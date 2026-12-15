# HRMS backend

Express and MongoDB backend written in JavaScript with ES modules.

## Setup

Use Node.js 24 and npm. You also need a working MongoDB Atlas connection (or a local MongoDB instance).

From the project root:

```powershell
cd server
npm ci
```

Create `.env` from `.env.example` only if `.env` does not already exist:

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

Edit your local `.env`:

| Setting | Purpose |
|---|---|
| `NODE_ENV` | `development`, `test`, or `production`; defaults to `development`. |
| `PORT` | API port; defaults to `3000`. |
| `MONGODB_URI` | Your MongoDB connection string. The example uses a local database; replace it with your Atlas URI if using Atlas. |
| `CLIENT_ORIGIN` | Frontend origin, such as `http://localhost:5173`, without an application path. |

For Atlas, configure a database user and network access for the machine running the server. Keep real credentials in `.env`, which is ignored by Git. Commit only placeholder settings in `.env.example`.

## Private file storage setup

Cloudinary configuration is available; module upload/download APIs are not implemented yet. Set `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET` together in local `server/.env`. With all three absent/blank, existing modules still start; partial configuration fails without printing values. Use a dedicated Media Library User application key, not a shared Root/Master Admin key. The official `cloudinary` SDK handles provider signing.

Objects are intended for `portal/<NODE_ENV>` folders. A restricted key needs folder permissions: Cloudinary currently assigns API-key folder roles through its Admin API, not the Console. For this one-time step only, supply a separate administrative key as `CLOUDINARY_SETUP_API_KEY` and `CLOUDINARY_SETUP_API_SECRET` locally, then run from the project root:

```powershell
node server/scripts/setup-storage-folder.js --grant-folder-access
```

The setup tool creates/finds only `portal/<NODE_ENV>` and grants the application key the folder Manager role, needed for upload/read and later file deletion. It does not grant global Master Admin or delete data. Remove the two setup variables afterward; never put them in deployment configuration. The runtime client only uses the three regular settings. Setup success must still be verified on the actual account.

On free Cloudinary environments, enable **Allow delivery of PDF and ZIP files** under Security if required. Enabling PDF delivery alone is not access control. The intended application design uses protected objects and backend-authorized reads; no permanent public payslip URLs. See [Cloudinary access controls](https://cloudinary.com/documentation/control_access_to_media) and [API-key folder permissions](https://cloudinary.com/documentation/permissions_assign_roles_api#assign_folder_roles_via_the_admin_api).

Explicit live verification (creates and retains up to two tiny fictional files, never connects to MongoDB):

```powershell
node server/scripts/verify-storage.js --upload-test-files
```

It checks protected PNG/raw-PDF byte delivery, unsigned original/public-path denial, and unsigned image-transform denial. Reports never include secrets or signed URLs. The probe is not a generic file-upload API or the final storage helpers. A failed probe is not live acceptance; retain its output to locate any created objects before an authorized cleanup. Use `--run-id=<previous UUID>` only to retry the same fictional run with unchanged fixtures; overwriting remains disabled.

Development verification, 3 December 2026: configuration tests, the folder-scoped grant and actual authenticated PNG/raw-PDF upload/read proof passed. Signed reads returned exact bytes and expected MIME; unsigned original/public paths and image transformation were denied. Temporary administrative setup settings were removed locally. This verifies the provider setup, not application file routes or module ownership checks, which are not built yet. Fictional proof files are retained; no database changes were made.

### Shared upload validation (Phase 3)

`createSingleFileUpload(purpose, { allowedFields: [] })` from `src/middlewares/upload.js` returns route-scoped middleware. Mount it **after** real authentication, module permission/ownership checks and the trusted mutation Origin check. It is not mounted on any production route yet. One multipart file field named `file` is required; text fields are rejected unless explicitly allowlisted. Modules still validate the allowed fields' business values with their own schemas.

The result is `req.uploadedFile = { buffer, mimeType, sizeBytes }`, validated from actual bytes. `validateFile({ buffer, purpose }, { signal })` from `src/utils/fileValidation.js` also provides internal revalidation for the private-upload helper. Header/filename validation is an early filter, not sufficient by itself.

| Purpose | Accepted content | Maximum bytes |
|---|---|---|
| `profilePhoto` | Decodable JPG/JPEG or PNG; filename and declared MIME must agree | 2,097,152 |
| `payslip` | Parseable, unencrypted PDF with at least one page | 5,242,880 |
| `leaveAttachment` | Decodable JPG/JPEG/PNG or parseable unencrypted PDF | 5,242,880 |
| `assetRequestPhoto` | Decodable JPG/JPEG or PNG | 2,097,152 |

Exact limits are accepted. Empty files, spoofed/mismatched content, unsupported types, extra files, malformed multipart input and unexpected/repeated fields return 400; oversize files return 413. JSON/base64 and client-provided remote URLs are not supported upload inputs. Only allowlisted purposes are enabled.

Technical guards: two active uploads per process (held until response completion/close), 20 attempts per IP per 15 minutes per middleware instance, a 30-second total request budget, at most eight allowlisted text fields with 1,024 bytes each, 50-byte field names, a 16-million-pixel image limit and a 10-second parser-worker budget. Busy slots return 503 and rate limiting returns 429; the request budget closes a stalled connection. Configure trusted proxies correctly at deployment before relying on IP limits. Limits are process-local, not a distributed global quota.

The user approved `multer` for bounded multipart reception, `sharp` for image decoding, and `pdf-lib` for PDF structural parsing. Parsing runs in a worker with a 64 MB old-generation JavaScript heap budget; this is not a total native-memory cap. Files are not rewritten, sanitized or malware-scanned. These checks detect invalid content supported by the decoders; they do not establish that every PDF stream/action is safe or render every page. Do not describe accepted files as malware-free.

Automated verification covers the middleware through a test-only Express route with simulated identities, actual multipart parsing and real local decoders. It does not verify profile/Payslip routes, real cookie integration for those unbuilt routes, or a deployed upload flow. No provider/database calls are made by this layer.

### Private upload helper (Phase 4)

`uploadPrivateFile({ buffer, purpose }, { signal } = {})` from `src/utils/fileStorage.js` is implemented. After module authorization, pass only the file Buffer and a server-selected `profilePhoto` or `payslip` purpose. The helper reuses content/size validation and streams to Cloudinary using a fresh UUID, purpose/environment folder, authenticated delivery and `overwrite: false`. No new package, route, model or database write is involved.

The result is exactly `{ storageKey, mimeType, sizeBytes }`, returned only after the provider confirms the expected ID, resource/delivery type, byte count and applicable format. `storageKey` is an internal `cld:v1:<environment>:<purpose>:<uuid>` reference. Save it in the owning module's private metadata, never expose it or the provider response as employee-facing JSON. A successful upload alone does not mean the module record has been saved.

Provider failures/inconsistent results return safe 502 errors, provider deadlines 504, absent configuration 503, and input/size errors retain their validation status. Each upload has a 15-second deadline and dedicated HTTPS agent; cancellation/timeout destroys its local stream/connections. It makes no automatic retry or deletion. Even after cancellation/timeout an object might already exist remotely, so a sanitized operation correlation is logged on a best-effort basis for later investigation. Database save/old-file cleanup belongs to Phase 6 integration.

Explicit helper verification (creates and retains three tiny fictional PNG/PDF/JPEG objects; no MongoDB connection):

```powershell
node server/scripts/verify-storage.js --upload-test-files --use-upload-helper
```

The helper generates fresh IDs; `--run-id` cannot be combined with this mode. Development acceptance on 3 December 2026 passed actual helper uploads, metadata checks, exact signed read bytes/MIME, unsigned original/public-path denial and unsigned image-transform denial. Provider error/timeout/cancellation paths were tested with simulated responses, not deliberately failed live uploads. Protected reading is implemented below; deletion, application file routes and module ownership integration remain later phases.

### Protected file reader (Phase 5)

`openPrivateFile(metadata, { signal } = {})` in `src/utils/fileStorage.js` returns `{ stream, mimeType, sizeBytes }`. **Authorize the module record before calling it.** Pass a plain object containing only its selected `{ storageKey, mimeType, sizeBytes }`; omit MongoDB subdocument bookkeeping such as `_id`. Never accept this metadata directly from the client. A storage key is not an access token.

The reader validates the v1 locator's current environment, supported purpose, generated UUID, MIME and positive integer size within the upload limit. Invalid stored metadata fails with 500 before provider access. It signs an authenticated, 60-second provider download URL internally and requests only the expected HTTPS Cloudinary API destination, without redirects or decompression. It returns no provider URL/response headers.

Before opening, it checks status, MIME, encoding and Content-Length when supplied. While streaming it enforces actual bytes and exact expected EOF, including chunked bodies. A 15-second total deadline covers connection, headers and body consumption; cancellation or destroying an unused stream closes its owned request/response/agent. Consume/pipe the stream promptly; simply receiving it does not complete a read.

Missing provider objects return a generic 404; provider permissions, redirects, network/content errors map to 502, deadlines to 504, and missing configuration to 503. Once the helper has returned, later failures are **stream errors**, not a second promise rejection. Already-sent file bytes cannot be replaced by a JSON error.

Controller recipe, to be adopted by the consuming module after real Auth/record authorization (no production endpoint is mounted by storage):

```js
const abort = new AbortController();
res.once('close', () => abort.abort());
res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
const forward = (error) => {
  if (res.destroyed) return;
  if (!res.headersSent) {
    for (const name of ['Content-Type', 'Content-Length', 'Content-Disposition']) {
      res.removeHeader(name);
    }
  }
  next(error); // Shared handler forwards errors after headers so Express closes.
};
try {
  const file = await openPrivateFile(metadata, { signal: abort.signal });
  if (file.stream.errored) throw file.stream.errored;
  const image = file.mimeType !== 'application/pdf';
  const name = image
    ? (file.mimeType === 'image/jpeg' ? 'profile.jpg' : 'profile.png')
    : 'payslip.pdf';
  res.set({
    'Content-Type': file.mimeType,
    'Content-Length': String(file.sizeBytes),
    'Content-Disposition': `${image ? 'inline' : 'attachment'}; filename="${name}"`,
  });
  file.stream.once('error', forward);
  file.stream.pipe(res);
} catch (error) { forward(error); }
```

The documented recipe is exercised in a test-only Express server with simulated access rules: safe headers, denial before provider requests, pre-header JSON errors, interrupted transfers and browser disconnects. It does not prove future profile/Payslip routes' real cookie/database permissions. Use only the trusted headers above, never forward provider cookies/location or put employee information into filenames.

Read-only provider verification can reuse the earlier fictional fixtures. Supply a local JSON array with their three exact metadata objects (PNG/PDF/JPEG) and run from the project root:

```powershell
node server/scripts/verify-storage.js --read-existing-files=path/to/local-fixture-metadata.json
```

This mode compares the new reader's bytes/MIME with known fictional fixtures and checks unsigned-access denial separately. It refuses upload/run-ID options, performs no uploads/deletions or database operations, and must not be pointed at real employee records. Development proof on 3 December 2026 passed for the three existing Phase 4 objects without creating more files. Fault/deadline/controller cases were tested with simulated provider streams.

### Exact deletion and replacement safety (Phase 6)

`deletePrivateFile(metadata, { signal } = {})` in `src/utils/fileStorage.js` deletes one **module-authorized, confirmed-unused** object. It reuses the same plain metadata/current-environment v1 locator checks as the reader; it does not decide ownership, retention, references or eligibility. Never pass a client-selected storage key as authority.

It calls the SDK's exact-ID destroy operation with authenticated delivery, derived image/raw type, PDF ID suffix where applicable and `invalidate: true`. Only `result: 'ok'` yields `{ deleted: true }`; confirmed `result: 'not found'` yields `{ deleted: false }`. Other responses/provider failures are safe 502 errors, deadlines 504, missing configuration 503 and invalid stored metadata 500 before a provider call. Cancellation is a safe failure, not confirmation of deletion.

The request has a dedicated agent and a 15-second absolute/provider deadline, with settle-once and late-callback protection. It does not retry, bulk-delete, scan folders, clear database references or create a queue. A timeout can occur after remote deletion; recheck eligibility before any retry. Invalidation is not instant erasure of already-delivered copies. Diagnostic logging is best effort; logging failure cannot replace the original deletion error.

Replacement/removal integration belongs to the module owner. An executable **test-only** recipe and simulated conditional-reference store are in [file-storage tests](tests/file-storage.test.js); they must not be imported as production services. Apply these steps to the actual authorized model operation:

1. Load the permitted current reference, validate/upload a fresh candidate and keep the old file available.
2. Conditionally save the candidate only if the exact expected reference still matches (including an initial null) and the account/record is still eligible. Use the module's actual model and permissions; never reuse a storage key for a new object or share one object across owning records under this recipe.
3. A confirmed matching save is business success. Then clean up the superseded old object. A confirmed no-match is a conflict; only that operation's confirmed-unused candidate is eligible for cleanup.
4. If a write throws with unknown commit outcome, retain both objects. An authoritative read that positively confirms the fresh candidate can establish the desired saved state. Seeing old/null/another reference, or a failed/stale read-back, does **not** prove a pending write cannot commit later; defer cleanup until that uncertainty is resolved.
5. Removal conditionally clears the expected reference first, then deletes the confirmed-unreferenced object. A stale remove must not delete the newer photo/document. Module-specific repeat-action response policy remains the module owner's decision.
6. Cleanup failure after a saved change must not make the API report that change as failed. Retain an internal cleanup item with safe locator/MIME/size/stage information. If cleanup recording also fails, preserve the business outcome and surface an internal recovery limitation; do not invent durable delivery or expose cleanup metadata to employee-facing JSON.

Manual retry must first establish that the associated uncertain write has a terminal/resolved outcome, then recheck current references and module retention/eligibility. A current-reference check alone cannot settle a still-pending write. Stop if the check is unavailable or the object is current. Already-absent deletion is safe to repeat after those checks.

Reliable retention of cleanup work is a **module rollout dependency**. The original helper work added no persistent cleanup mechanism; the approved Leave/Assets journal below now supplies the shared foundation. Its consuming routes and real database/provider verification remain pending. Payslip publication/replacement/deletion/retention policies remain undecided. A still owns actual Employee/profile mutations.

### Leave/Assets file foundation — integration Phase 1

Shared validation/upload/read/delete support now accepts `leaveAttachment` (PDF/JPEG/PNG, maximum 5,242,880 bytes) and `assetRequestPhoto` (JPEG/PNG, maximum 2,097,152 bytes). Resource type follows validated MIME: PDF is authenticated raw with a `.pdf` public-ID suffix; images are authenticated image resources. Existing profilePhoto/payslip v1 locators remain compatible. No package or environment setting was added.

Leave has one optional private `attachment`; AssetRequest has private `photos` (maximum two, repair/return only). Both are excluded from ordinary queries. Old records default to null/empty without migration. Stored metadata is `{ storageKey, mimeType, sizeBytes, uploadedAt }`, with a generated local `_id` for each photo. Future module serializers must map permitted fields explicitly; none of these provider keys belongs in public JSON. These fields do not add HTTP file endpoints yet.

The approved `FileOperation` model in `src/modules/storage/` records intent before upload, target/owner, generated operation UUID, validated metadata and expected previous keys. It has no TTL. Internal service calls are:

- `startFileUpload({ actorId, module, requestId, buffer }, { signal })`: module is `leave` or `assets`. Rechecks active employee ownership/Pending state and durably saves intent, then uploads outside the transaction. Returns the operation ID, file metadata and old-key snapshot. The module must check route eligibility before receiving multipart bytes, then conditionally commit the reference against that snapshot/status/count.
- `confirmFileAttached({ id, actorId, session })`: call after the reference write in the **same transaction**. Verifies owner, Pending state and matching confirmed metadata; marks ready -> attached. All errors must abort that transaction.
- `scheduleFileCleanup({ id, actorId, session })`: call in the transaction that removes/replaces an attached reference. Rechecks absence and active owner/Pending state before marking cleanup. Only confirmed ready candidates may be abandoned after a request closes. All errors must abort the reference transaction. No old key may be shared/reused or reattached once cleanup begins.
- `processFileCleanup({ id })`: exact eligible operation only; rechecks target references and claims a 60-second lease transactionally, deletes outside transaction retries, then records deleted/already absent or retryable failure. A missing parent, current reference or unresolved upload is held. Failed recording leaves a recoverable lease. Consumers must preserve a confirmed successful business save if later cleanup fails.

Recovery commands, run from the project root using the existing configured database:

```powershell
npm --prefix server run file:recovery -- --list
npm --prefix server run file:recovery -- --id=<operation-UUID>
npm --prefix server run file:recovery -- --confirm-upload --id=<operation-UUID>
npm --prefix server run file:recovery -- --queue-cleanup --id=<operation-UUID>
npm --prefix server run file:recovery -- --retry-delete --id=<operation-UUID>
```

Replace the placeholder UUID before running. No arguments means bounded read-only inspection (oldest 20 non-deleted operations, current environment, safe states/IDs only). `--confirm-upload` consumes a complete bounded private read before uploading/unknown -> ready; absent/failed reads keep the unresolved state. It cannot confirm that a business reference committed. `--queue-cleanup` transactionally abandons only a ready, unreferenced candidate. Neither command deletes bytes. **`--retry-delete` deletes the exact eligible provider object**; obtain authorization for that specific disposable object before running it. It cannot delete attached/unknown/ready files or historical evidence. No automatic sweep, scheduler, database drop or new phase database is introduced.

Transaction fencing resolves the dangerous late-commit case: reference attachment and ready -> attached must commit together; ready -> cleanup writes the same operation document. They cannot both win. Seeing an old parent reference alone is never sufficient. If upload acknowledgement is uncertain, uploading/unknown remains held until a full read confirms existence; it is never automatically timed out into deletion. Provider I/O is outside transaction callbacks. Read/upload/delete helper inputs remain plain three-field metadata, omitting subdocument timestamps/IDs.

Phase 1 supplied the local foundation. Phase 2 now connects Leave routes/public file metadata as described below; Assets photo routes, true MongoDB races/rollback and new-purpose Cloudinary permissions/deletion remain integration acceptance work. Existing core request/status policies remain unchanged.

Phase 6 deletion/failure and replacement/removal tests use simulated provider/database operations. **No live object was deleted**, including the earlier provider proof files. Actual Cloudinary deletion acceptance requires explicit approval for a named disposable object; real module writes, races, rollback and cleanup durability remain integration work.

### Profile-picture handoff for A (Phase 7)

**Handoff prepared; not sent or acknowledged. Profile-picture endpoints are not implemented in this checkout.** A owns the Employee routes/services, real account/ownership checks and conditional reference writes. The lead owns the shared middleware, storage helpers and later Payslips. Everyone active and signed in may view profile pictures across companies; this grants no access to unrelated private documents or another account's mutations.

| Shared interface | What A uses it for |
|---|---|
| `createSingleFileUpload('profilePhoto')` | One multipart field named `file`; JPG/JPEG/PNG, up to 2,097,152 bytes; no text fields by default |
| `uploadPrivateFile({ buffer, purpose }, { signal })` | Upload a fresh protected object and return private metadata; never save the Employee itself |
| `openPrivateFile(metadata, { signal })` | Read an already-authorized stored photo as a bounded stream; use the controller recipe above |
| `deletePrivateFile(metadata, { signal })` | Delete an exact confirmed-unused object after module eligibility/retention checks |
| `validateFile({ buffer, purpose }, { signal })` | Internal validation when needed; uploadPrivateFile already revalidates actual bytes |

Imports from an A-owned file under `server/src/modules/employees/`:

```js
import { createSingleFileUpload } from '../../middlewares/upload.js';
import { uploadPrivateFile, openPrivateFile, deletePrivateFile } from '../../utils/fileStorage.js';
```

Required route order: real authentication -> module role/own-profile authorization -> trusted mutation Origin check -> upload middleware -> controller/service. Keep no-store responses, the existing error handler and actual stored account checks. Do not add another login implementation or fake actor headers.

Upload mapping inside an already-authorized controller (fragment, **not a completed endpoint**):

```js
const abort = new AbortController();
res.once('close', () => abort.abort());
const candidate = await uploadPrivateFile({
  buffer: req.uploadedFile.buffer,
  purpose: 'profilePhoto', // Server choice; never read it from the upload form.
}, { signal: abort.signal });
// A must now perform the conditional Employee update and follow Phase 6's
// confirmed/unknown-save cleanup rules. Upload success alone is not profile success.
```

Do not pass the whole req.uploadedFile object: it contains MIME/size fields that the upload helper deliberately does not accept as input. Take the Buffer reference before the middleware releases request-owned references at response completion. Passing the Buffer into the awaited call is sufficient; no extra byte copy is required.

Select `+profilePhoto` only in an authorized Employee operation, then explicitly map its metadata:

```js
const metadata = employee.profilePhoto ? {
  storageKey: employee.profilePhoto.storageKey,
  mimeType: employee.profilePhoto.mimeType,
  sizeBytes: employee.profilePhoto.sizeBytes,
} : null;
```

Do not pass subdocument `_id`/Mongoose bookkeeping to the reader/deleter. Keep profilePhoto private in normal employee serialization. Return only the agreed backend photo URL field or null. The photo read route returns 404 without calling storage when there is no stored photo. Do not create a public provider URL fallback.

| Profile photo write API | Use |
|---|---|
| `PUT /api/employees/me/photo` | Initial upload or replace the caller's own picture |
| `DELETE /api/employees/me/photo` | Remove the caller's own picture reference, then eligible cleanup |

Profile photo reference writes match the previous key and the employee's current account eligibility. The shared journal records Employee uploads and fences cleanup in the same transaction as each reference change. A cleanup failure after a confirmed change remains an internal recovery item.

The existing recovery CLI can retry pending profile photo cleanup by operation ID. There is no automatic cleanup sweep. An isolated MongoDB replica-set check exercised upload, read, competing replacement and removal with simulated storage. Live Cloudinary and provider timeout verification remain separate.

Check real login cookies and browser photo delivery using the actual frontend/API hostnames. Current Auth cookies use SameSite=Lax with `/api` path; a backend image URL alone does not establish successful credential delivery for unrelated hosting sites. Coordinate any Auth/cookie changes with A instead of silently changing middleware or exposing files publicly. No frontend or deployment changes are performed by this handoff.

The automated profile photo tests exercise real HTTP routes, cookies, multipart parsing and image validation with simulated database and storage calls.

### Final shared-storage review (Phase 8)

The shared config, bounded upload validation, private upload/read/delete helpers and test-only integration recipes are implemented. This is the foundation for consuming modules; no profile/Payslip production endpoints are mounted here.

Actual provider evidence: Phase 4 verified protected PNG/JPEG/PDF uploads/readback; Phase 5 verified the new reader against the same existing objects, including exact bytes/MIME and unsigned denial. Deletion/timeout/cancellation and conditional-reference recipes have simulated coverage. No live Cloudinary deletion, real Employee/Payslip reference integration or crash-safe cleanup has been verified. The earlier fictional files remain untouched by final review. The final full backend run passed 337 tests (0 failed/skipped). Review also hardened upload diagnostics failures so the original promise rejects, and rejected non-string upload purposes; both have regression coverage.

Outstanding before operational module rollout: A's agreement/implementation; actual Auth/database/competing-write tests; reliable retained cleanup/recovery; approved Payslip rules; production folder permissions/key setup, browser credential delivery, proxy settings and deployment support/resource budgets for installed parsers. A development-folder grant does not establish production access. Do not equate a prepared handoff or passing helper tests with deployed readiness.

## Run

From `server/`:

```powershell
npm start
```

The database connects before the server listens. Expected output with valid settings:

```text
MongoDB connected
Server is running on port 3000
```

Open [the health endpoint](http://localhost:3000/api/health):

```json
{
  "success": true,
  "message": "Server is running"
}
```

Use your configured port if it differs from `3000`. This endpoint checks that HTTP requests are being answered; it does not check ongoing database connectivity.

## Signup options

Signup uses the active options returned by these public endpoints:

- `GET /api/organizations/companies`
- `GET /api/organizations/departments`
- `GET /api/organizations/designations`

The server initializes the default options once per database. Send the selected `_id` from each list as `company`, `department`, and `designation` in `POST /api/auth/signup`.
The default options follow the signup form order. Send `phone` as a 10-digit string and dates as `YYYY-MM-DD`. Leave `joinDate` blank or omit it if unknown. The Role field can be omitted or sent as `"employee"`.
New signup and reset passwords require at least 8 characters and at most 72 UTF-8 bytes. Existing passwords still work for login.

A successful signup creates a `pending` employee account and returns its ID and a message to wait for Admin approval.

## Organization maintenance

For each of `companies`, `departments`, and `designations`, an active Admin can use the following endpoints with the Admin login cookies.

- `POST /api/organizations/<collection>` with `{"name":"..."}` creates an option. Names must be unique within the collection.
- `PATCH /api/organizations/<collection>/:id` with `{"name":"..."}` renames it. Send `{"isActive":false}` to hide it from signup while keeping employee references, or `{"isActive":true}` to reactivate it.
- `DELETE /api/organizations/<collection>/:id` permanently deletes an unused option. It returns `409` for options referenced by an account or reserved by an in-progress signup. Initial default options can be renamed or deleted under the same rules.

All three collections accept new options. New departments use the agreed ISO weekdays (IT Monday–Friday, others Monday–Saturday). Existing schedules require a separate historical policy before they can be changed.

## Admin approval

To set up the first Admin, start the server once to initialize the organization options. Save a private JSON file outside the repo with the same fields as signup, using the Admin's email, password and active organization IDs. Omit `role`. From `server/`, run the command with the actual file path:

```powershell
npm.cmd run admin:bootstrap -- 'C:\path\admin-signup.json'
```

The command creates an active Admin in the same database as the API. If an Admin already exists, use that account. Delete the private JSON file after setup.

1. Log in with the Admin credentials at `POST /api/auth/login`. Keep the cookies in Postman and use the same host for the next requests.
2. Send `GET /api/employees/registrations?status=pending`. The response includes pending registrations and their `_id` values.
3. Send `PATCH /api/employees/:id/approval` with that employee's `_id`. Approve with `{"decision":"approve","joinDate":"2026-01-05"}` using the Admin-confirmed joining date. The response includes the saved date. Reject with `{"decision":"reject"}`. A registration already reviewed returns `409`.
4. Log in with the employee's credentials after approval. Correct credentials for a pending or rejected registration return `403`.

## Login

Send `email` and `password` as JSON to `POST /api/auth/login`. Active accounts receive a 15-minute access JWT in `hrms_session` and a refresh token in `hrms_refresh`. Both cookies are HttpOnly. A login session lasts up to 10 days from the initial login. Pending, rejected, and disabled accounts receive `403` after credential verification. Incorrect credentials return `401`.

- `GET /api/auth/me` returns the safe account details for the current session. In Postman, send it after login with the session cookie.
- `POST /api/auth/refresh` takes no body. Use the same host as login so Postman sends `hrms_refresh`. A successful response rotates both cookies and keeps the original session expiry. A confirmed replay of a used refresh token revokes that device's session. A competing rotation may return `409`. Clients should send one refresh at a time per session.
- `POST /api/auth/logout` revokes the current session and clears both cookies. It can use a valid refresh cookie if the access JWT has expired.

Production requires `JWT_SECRET`. Generate it with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` and set it in the deployment environment. Local development generates a temporary key when the setting is absent. That key changes on restart.

Session cookies use `SameSite=Lax` and add `Secure` in production. Deploy the frontend and API on the same site for browser requests that use these cookies. The login rate limit uses process memory and the Express client IP. Review trusted proxy and shared rate-limit settings before running behind a proxy or scaling to multiple instances.

## My Profile

- `GET /api/employees/me` returns the signed-in employee's profile, including organization labels as `{ _id, name }`, joining date, and `workMode: "office"`. `profilePhoto` is the authorized backend image URL or `null`.
- `PATCH /api/employees/me` accepts any nonempty subset of `fullName`, `phone`, `dateOfBirth`, and `gender`. It returns the updated profile. Send a 10-digit phone string and a DOB in `YYYY-MM-DD` format. Employment/account fields, including department and designation, are rejected with 400; a rejected mixed request saves none of its fields.
- `GET /api/employees/:id/photo` streams a stored JPG or PNG to any actively signed-in account. In Postman, log in at `POST /api/auth/login`, keep the session cookie, and use the target employee's `_id` in the URL. The request has no body. An employee without a stored picture returns `404`. The response uses `Cache-Control: no-store` and contains only image bytes on success.
- `PUT /api/employees/me/photo` accepts one `file` field in `multipart/form-data`. Send a JPG or PNG up to 2 MB. The active employee can upload or replace only their own picture. The response includes `data.profilePhoto` with the authorized backend URL.
- `DELETE /api/employees/me/photo` removes the active employee's own picture. Send an empty body. Success returns `data.profilePhoto: null`. Removing an absent picture returns `404`.

Photo writes require transaction-capable MongoDB and configured private Cloudinary storage. In Postman, log in as a test employee, keep the login cookie, and select an image under **Body → form-data** with the key `file` and type **File** for each PUT request. Check the image with GET, then send DELETE with an empty body and confirm GET returns `404`.

Profile self-service uses an active Employee session cookie. Company, department, designation and joining-date updates use the separate Admin employment route below.

### Employee directory and employment

- `GET /api/employees` uses session cookies. Employees see active employees of their own company. Admins can see active employees across companies. Pass optional `search` (name or designation), `department` (department ID), `page` (default `1`) and `limit` (default `20`, max `100`) in the URL. The response includes safe identity/organization fields, the authorized `profilePhoto` path or `null`, and `pagination`. Directory access does not disclose contact details, DOB, joining date or presence.
- `PATCH /api/employees/:id/employment` requires an active Admin session. Send a JSON body with at least one of `company`, `department`, `designation` (active organization IDs) or `joinDate` (verified `YYYY-MM-DD`, no future dates). The target must be an active or disabled employee who has passed registration approval. Success returns the employee ID, current organization IDs, joining date and account status. An identical retry returns the current details.
- Employment writes require transaction-capable MongoDB. Department and joining-date changes with pending or approved Leave return `409`. Existing Attendance blocks department changes and joining-date changes that would put an existing record before the new joining date. These checks prevent historical recalculation while the history policy is pending. A rejected mixed request applies none of its changes.

## Password recovery

Configure `SMTP_HOST`, `SMTP_PORT`, and `SMTP_FROM` in the backend environment. Set both `SMTP_USER` and `SMTP_PASSWORD` if your relay requires authentication. Recovery uses the email the employee entered during signup.

### Leave approval/rejection emails

New Admin decisions atomically store a private `decisionEmail` delivery record on the same Leave document. The existing decision API and response shape are unchanged. Both approval and rejection email the employee's registered address captured at decision time, using the existing SMTP settings and a branded HTML/plain-text template. Content includes the employee name, decision, type, date range, working-day count, decision time in IST and optional Admin remark. Private reasons and attachments are not emailed.

The normal server starts the bounded delivery worker after listening, runs it immediately and then 30 seconds after each completed batch, and stops scheduling it when the listener closes. SMTP is never called from a transaction. Up to ten due jobs are processed per batch, with atomic claims across workers. Five total attempts are allowed for definite temporary failures, with exponential delays starting at one minute. Definite permanent failures stop; an interrupted send, expired claim or uncertain post-send acknowledgement is held as `uncertain` rather than automatically resent. Stable Message-IDs and claims reduce duplicate attempts, but SMTP does not guarantee exactly-once inbox delivery. `sent` means the configured SMTP relay accepted the recipient, not proof of inbox arrival.

`LEAVE_EMAIL_ENABLED=true` is the default; set it to `false` to pause the automatic worker. Missing SMTP or a paused worker retains queued work for later processing. Starting the server with working SMTP catches up queued new decisions; existing older decisions with no delivery record are never replayed. The worker requires an awake server process, so sleeping hosting delays delivery until restart/wakeup. Deployment supervision and operator handling of `failed`/`uncertain` records remain operational tasks; never blindly reset uncertain sends. `processLeaveDecisionEmails({ requestId, limit })` is a trusted internal exact-ID processing entry point, not a public route. It does not reset held/failed deliveries. No inbox, generic notification API, separate queue collection or retention/purge job is added here.

Development verification (9 December 2026): **494 automated tests** passed. **50 real Auth/MongoDB/SMTP checks** verified the decision/delivery transaction, an actual rollback, controlled temporary failure/backoff, competing workers, repeated processing, private response fields and balance preservation. Exactly two fictional sample emails were accepted by SMTP at the user's explicitly authorized test inbox; no other recipient was used for real sends. Test-only jobs were redirected to that inbox outside production APIs. Eight preexisting business collections were unchanged, and fictional records/files were retained. Deployed scheduling and inbox placement are not implied verified.

- `POST /api/auth/forgot-password` takes `{"email":"employee@example.test"}`. With email delivery configured it returns the same `202` response for eligible and unknown accounts. The reset link goes to the active account's email.
- `POST /api/auth/reset-password` takes `token`, `password`, and `confirmPassword` as JSON. The frontend reset page can read the token from the emailed link's `#token=...` fragment. The token expires after 15 minutes and can be used once. A successful reset invalidates previous sessions. Without SMTP configuration the request-link endpoint returns `503`.

## Tests

From `server/`:

```powershell
npm test
```

Tests cover configuration validation, middleware/error responses, the health endpoint, and startup ordering/failure. They use fictional settings and mocked database connections, so they do not need Atlas or verify a real Atlas connection. HTTP tests use temporary local ports.

## Folder guide

```text
server.js           Starts the server after connecting to MongoDB
src/app.js          Express middleware, router mounting, health endpoint
src/config/         Validated environment settings and database connection
src/middlewares/    Shared request/error middleware
src/utils/          Shared helpers, including AppError
src/modules/        Feature routes, controllers, services, models, validation
tests/              Automated checks
.env.example        Placeholder environment settings
```

Import feature routers in `src/app.js` and mount them on `apiRouter`. The router adds the `/api` prefix. Define individual endpoints in their module's routes file.

## Employee Dashboard

- `GET /api/dashboard/me` requires an active employee session and accepts no query fields. Returns safe identity, current Paid balance, current-month overlapping Approved request count and Paid working days, all-time Pending count, latest five minimal requests, this week's plan and today's Attendance.
- `GET /api/dashboard/me/week?date=YYYY-MM-DD` returns Monday-Sunday containing the optional date; omission selects this week. It includes own Approved counted Leave, the current department schedule and holidays/closures. Office is planned work, not physical presence.
- Both responses are private/no-store. Invalid/unknown/repeated filters return 400; inconsistent history returns 409. Missing verified context is explicitly unavailable. Limits are 5,000 monthly/weekly request rows, 1,000 weekly holidays and 2 MiB JSON; excessive results return 413.
- Internship reports `internship_not_verified` until verified data arrives. A read-only Employee/Department adapter avoids changes to teammate-owned files. Leave/context/holidays share a snapshot; Attendance uses its existing separate clock/read. Office-date drift returns 409 requesting refresh. Shared Attendance clock/session integration and real Dashboard acceptance remain pending.

## Current stage

Implemented: health check, automatic organization lookup initialization, Admin organization maintenance, public signup, Admin registration approval with a verified joining date, own employee profile, active-account login, current session lookup, refresh, logout, password recovery, Attendance punch-in/out, history and correction APIs, eleven Leave APIs (eight core plus three attachments), four Holiday APIs, twenty Assets APIs (fifteen core, four request-photo and one Admin receipt), and eight Payslip APIs. Startup retains both the Payslip index initialization and the Attendance automatic punch-out job.

Assets supports categories, inventory, direct assignments, additional-equipment requests, repair, confirmed returns, private repair/return photos and Admin physical receipt from active/disabled holders. It uses real Auth cookies, trusted mutation Origin checks and `Cache-Control: no-store`. See [Assets API](#assets-api) below. Inventory/new-equipment photos and notifications remain outside this scope.

Leave and Holidays are mounted at `/api/leave` and `/api/holidays`. Both use the real `authenticate` middleware before module permission/ownership checks, and responses use `Cache-Control: no-store`. POST/PATCH/DELETE requests use the same trusted-origin check as Auth. Non-browser clients such as Postman can omit Origin and browser fetch-metadata headers.

To use them, log in at `POST /api/auth/login` and retain the `hrms_session` cookie on the same host. Employees can read their balance, submit/list/view/cancel their own Pending requests, read usage, and list holidays. Admins can review/decide Leave and create/edit/delete holidays. Admin accounts do not have employee self-service Leave access. Paid Leave needs a verified joining date and reconciled usage history; submission also needs a configured department schedule.

Automated integration tests use the main app, login-issued cookies and real JWT/session validation with simulated database calls. After the two merge-repair steps, the full suite passed 455 tests. Separate merged-backend acceptance on 7 December completed 103 real HTTP checks using actual Auth, MongoDB and Cloudinary in the existing `test` database. All expected statuses, persisted-state assertions and exact PDF/PNG comparisons passed. The merge conflict markers are resolved, employee self-profile fields are restricted, and the startup index-failure test now asserts that Payslip initialization is actually reached.

Pending: shared employee/Leave consumer services, dashboard, calendar, reports, notification/email workflows, historical Leave-calendar policy and actual provider-deletion acceptance. The implemented merged core flows passed development integration acceptance below; this does not mark unbuilt features or deployment complete. The user asked to keep live files and delegated the Postman-equivalent walkthrough to the agent. Production deployment remains separate.

### Merged-backend real acceptance — 7 December 2026

| Area | Verified against real dependencies |
|---|---|
| Account flow | Signup with active organization IDs; Pending login rejection; approval requires an explicit verified joining date; approved login; repeated approval denied; refresh and logout revoke access as expected |
| Profile | Real populated organization labels and stored personal edits; employment/account fields rejected, including mixed requests without partial writes; no password/internal fields exposed |
| Organizations | Public lookups; Admin creates/renames fictional options; duplicate and employee-write denial; deletion of a referenced option denied; deactivation hides it from signup while existing profile labels remain; historical schedule changes denied |
| Attendance | Location range/accuracy validation with fictional coordinates; one punch-in/out per day, repeat-action denial, own/Admin history and role scopes; real transactional correction approval, duplicate Pending request denial, rejection without time changes and direct correction with stored audit |
| Automatic punch-out | Real database helper invoked at a controlled historical cutoff for the new fictional employee only; saved 23:59 IST and automatic source. This did not run a global scheduler or modify existing attendance |
| Leave/Holidays | Non-closure holiday creation/update/filtering and write/duplicate denial; verified-date paid balance; submission, attachment upload, approval, read-only evidence after approval, paginated lists, usage and Pending cancellation. One approved paid day changed available balance 84 → 83 |
| Assets | Category/inventory/assignment, repair photo upload, approval/completion, return receipt and reissue. Exact PNG retained for the original owner; later holder could not read prior evidence |
| Payslips | Publication, exact private PDF, foreign denial, correction, withdrawal, denied hidden access, explicit republish, retained Admin original and standard pagination |

All six scenario groups passed, with zero unexpected HTTP statuses. Fingerprints were unchanged for preexisting Leave, Holiday, Asset, AssetRequest, AssetAssignment, Payslip, Attendance and AttendanceCorrection records. Only fictional new business records were created/updated; ordinary authentication sessions and inventory numbering advanced as part of the flows. No provider objects or business records were deleted. Successful organization deletion and live storage cleanup were intentionally skipped. Four uploaded proof files (three PDFs and one PNG) remain retained.

Attendance correction/cutoff history fixtures were created only for the new fictional employee. Device GPS authenticity, full scheduler timing/restarts, new Attendance concurrency/failure variants, SMTP delivery and production hosting were not established by these checks. Existing automated coverage remains distinct from real evidence. No manual Postman repeat is required for the tested backend flows.

## Assets API

Twenty protected routes cover categories, inventory, assignments, equipment/repair/return requests, private request photos and Admin physical receipt. Existing Auth, trusted mutation Origin and no-store rules apply.

`POST /api/assets/:id/recover` lets active Admin confirm physical receipt from an active/disabled employee holder. Strict JSON: `{ "assignmentId": "<current assignment ID>", "received": true, "reason": "Physically received during handover" }`; trimmed reason is 1–1,000 characters, and query/extra fields are rejected. Server-owned actor/time/holder data cannot be supplied by the caller.

In one guarded transaction it closes only the current captured assignment, completes its open return or cancels its open repair with explicit recovery metadata, and makes the equipment available. Original decisions/remarks and retained photos remain unchanged. Inactive categories do not block receipt. No open request is required. Pending returns completed by physical receipt have no invented earlier approval. Merely disabling an account never releases its equipment.

Success: `{ success: true, message: 'Equipment received', data: { asset, receipt, request } }`, where `receipt` contains assignmentId/employeeId/returnedBy/returnedAt/method (`admin_recovery`)/reason and `request` is safe affected metadata or null. Affected requests expose optional `recovery: { receivedBy, receivedAt, reason }` in existing permitted histories. Assignment records retain returnMethod/returnReason with their original issue history. Stale/repeat/conflicting receipt returns 409 and never releases equipment reissued to another assignment. Missing asset is 404; invalid input 400; denied actor 403; missing session 401. Unexpected errors roll back all receipt changes.

Phase 2 verification, 9 December: 579 full-suite passes and 125 real Auth/MongoDB/HTTP assertions, including receipt/repair/reissue races, rollback and retained PNG owner/Admin byte reads with foreign/anonymous denial. Two fictional PNG uploads across the retained test attempts remain stored; no provider deletion, live mail or global worker ran. Employee guard versions/timestamps and Auth display fields legitimately advanced; existing business fields were preserved. Operational Phase 3 was explicitly deferred and is not claimed complete.

## Payslip API

All routes use real Auth cookies and no-store responses. Mutations require an active Admin and trusted browser Origin; recipients may be active or disabled Employee-role accounts. Disabled accounts remain unable to log in. One record is allowed per employee and past/current IST salary month; no payroll calculation/PDF generation is included.

| Method | Path | Access / input |
|---|---|---|
| POST | `/api/payslips` | Admin; multipart `employeeId`, `year`, `month`, PDF `file`; initial publication, 201 |
| GET | `/api/payslips/me` | Employee's own published latest documents; period/pagination filters |
| GET | `/api/payslips` | Admin; employee/period/status/pagination filters |
| GET | `/api/payslips/:id` | Published owner metadata or Admin bounded revision/action history |
| GET | `/api/payslips/:id/file` | Published owner latest PDF; Admin may select `version`; optional `download=true` |
| PUT | `/api/payslips/:id/file` | Admin; multipart PDF `file` and required `correctionReason`; appends a retained revision |
| PATCH | `/api/payslips/:id/withdraw` | Admin; JSON `{ "reason": "Incorrect total" }`; hides document without deleting PDFs |
| PATCH | `/api/payslips/:id/publish` | Admin; `{}` or no body; explicitly restores the latest confirmed, readable PDF |

PDFs are private, at most 5,242,880 bytes; reasons are trimmed/nonblank, maximum 1,000 characters. Unknown input fields are rejected. JSON uses `{ success, message, data }`; list `data` is an array with top-level `pagination`. Responses exclude provider keys/URLs and `__v`. Admin history uses `historyPage`/`historyLimit`; employee file requests cannot select a version.

Corrections preserve employee/period/company and publication status. Old PDFs remain Admin-only. Withdrawn documents disappear from employee lists and return 404 for employee detail/file access. Republish verifies the latest attached journal reference and consumes its complete bounded private stream outside the transaction before conditionally restoring access. It adds no PDF revision. Existing downloads cannot be revoked. There is no purge, TTL or hard-delete endpoint.

Mutations guard stored actor/recipient eligibility and compare exact prior status/version/`__v`; conflicting/repeated actions return 409. Candidate revision/history and journal attachment save atomically; failed corrections preserve the prior PDF. FileOperation also verifies the exact next current revision and captured visibility. Uncertain acknowledgements remain fenced; retained revisions never enter normal cleanup.

Final development acceptance, 7 December: **429 automated tests passed**. Phase 4–5 completed **51 real HTTP checks plus two concurrent corrections**; Phase 6 added **13 real API checks**, unsigned-delivery probes and credentialed-Origin verification. Actual Auth/MongoDB/Cloudinary evidence covers exact retained/current PDFs, hidden corrections/republish, active/disabled recipients, denied/invalid inputs, competing actions, real rollback and controlled lost commit/upload acknowledgements. Unsigned authenticated/public CDN paths returned 401/404. Fingerprints of preexisting records in six business collections were unchanged. Provider deadlines/deletion failures and remaining exceptional stream variants have simulated coverage. All uploads were retained; live deletion was skipped and production deployment remains separate.

Startup awaits `Payslip.init()` before listening; an initialization failure stops startup without exposing database details. The real development monthly unique index and absence of TTL were inspected. If overriding Mongoose auto-indexing for deployment, provision and verify indexes explicitly. Production still requires transaction-capable MongoDB, server-only Cloudinary credentials and production folder grants, valid persistent JWT secret, HTTPS and exact frontend Origin. Secure/HttpOnly/Lax cookies assume same-site frontend/API; a cross-site hosting choice requires Auth coordination. Verify browser credential delivery, proxy/rate-limit settings and hosting upload/resource limits in the actual target environment.

An HTTP failure after a mutation may have an uncertain outcome: reload Admin detail/list before repeating it. Committed/attached versions are retained, never cleanup candidates. The existing `file:recovery` CLI supports safe exact-ID inspection and full-private-read confirmation of uncertain uploads; confirmation does not publish a document. No automatic cleanup sweep or retention purge runs. Do not invoke live deletion while the keep-files instruction applies. No manual Postman repeat is required for accepted backend flows.

## Reports — JSON and CSV APIs

Reports are Leave-focused. `GET /api/reports/leave/me` lets an active employee read their own report; `GET /api/reports/leave/employees/:employeeId` lets an active Admin read one active/disabled employee's retained report. Append `/export` to either path for a complete matching CSV. All four require real Auth cookies and return `Cache-Control: no-store`. Admin accounts cannot use employee-only `/me` or its export.

Optional filters are inclusive `from`/`to` (both or neither, max 366 dates), `type=paid|permission`, `status=pending|approved|rejected|cancelled`, `page` (default 1) and `limit` (default 20, max 100). Without dates, the current IST calendar year is selected. Unknown/repeated/object filters and unsafe IDs/offsets fail. At most 5,000 matching requests are processed; overflow returns 413 rather than truncating.

JSON success is `{ success: true, message: 'Leave report retrieved', data, pagination }`. `data` includes safe `employee`, resolved `period`/`filters`, `generatedAt`, `summary`, `charts`, `currentBalance`, paged `requests` and `availability`. Top-level pagination contains page/limit/total/totalPages. Summary/charts cover every match; only request details are paginated. The internal full `rows` array, reasons, remarks, files, calendars, email-delivery metadata and employee contacts are excluded. `canExport` expresses matching data eligibility; download authorization/limits are checked again.

CSV accepts the same date/type/status filters but rejects pagination/unknown fields. It exports every matching request in stable order, independent of the visible JSON page. The 16 columns identify the employee, selected report period/timezone/filters, generation time, request ID/type/status, both dates, whole-request days, Approved days within this period and application time in IST. Dates use `YYYY-MM-DD`; UTC/IST timestamps are explicitly labelled. UTF-8 BOM, CRLF records, quote escaping and formula-prefix protection are applied. Success is an attachment with `text/csv; charset=utf-8` and filename `leave-report_YYYY-MM-DD_to_YYYY-MM-DD.csv`. No matches returns JSON 409. The 5,000-row and 10 MiB file limits fail clearly with 413; validation completes before download headers, with no silent truncation or partial attachment. No Cloudinary/disk hosting or email export is used.

Final Reports development acceptance (9 December): 543 automated passes and 138 real Auth/MongoDB/HTTP/CSV checks, including independently parsed downloads, full export versus paged JSON reconciliation, actual name escaping, disabled-target history, legacy errors and snapshot/concurrent-fixture consistency. Eight preexisting business collections were unchanged and fictional fixtures/proof files retained; no email/provider/global job/deletion ran. Native Excel behavior, frontend and production deployment were not verified by this acceptance.

Date filters select overlapping requests. Each request counts once in its first overlapping month. Approved Paid/Permission working days are clipped to the selected period; null percentages mean no Approved days. Current Paid balance is today's unfiltered result, not a historical closing balance. Disabled-target history remains available to Admin with an explicit unavailable-balance state. Unverifiable partial legacy dates return 409 requiring reconciliation; source failures are not disguised as empty success. Reads use a consistent source snapshot but later requests can see new decisions. No report record, frontend, email/provider action or background job is added.

## Leave attachments — integration Phase 2

Real Auth cookies, current stored account permissions, no-store responses and trusted mutation Origin apply. Create the request with the existing JSON endpoint first; attachment upload is optional and separate. A failed file call does not undo that request. One PDF/JPG/JPEG/PNG, at most 5,242,880 bytes, is permitted. No query parameters or client-selected identity/key/URL is accepted.

| Method | Path | Access / result |
|---|---|---|
| PUT | `/api/leave/requests/:id/attachment` | Active employee owner, Pending only. One multipart `file`, no text fields. Adds/replaces; 200 |
| GET | `/api/leave/requests/:id/attachment` | Active owner or Admin, including Approved/Rejected/Cancelled history. Private bytes; 200 |
| DELETE | `/api/leave/requests/:id/attachment` | Active employee owner, Pending only. No body or empty JSON object; 200 |

PUT returns `{ success: true, message: "Leave attachment saved", data: { attachment: { mimeType, sizeBytes, uploadedAt, url } } }`. DELETE returns `{ success: true, message: "Leave attachment removed", data: { attachment: null } }`. Owner/Admin lists and details include the same safe attachment field; creation returns null, and legacy missing references map to null. Existing decision/cancellation response shapes are unchanged. Original filenames, storage keys, journal IDs and provider URLs are not public fields.

GET streams through the backend with trusted Content-Type/Length, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and a fixed safe filename. Images use inline disposition; PDFs use attachment disposition. Upstream/disconnect errors stop the stream; partially delivered bytes cannot become a successful completed download. No provider headers, cookies, redirects or signed URLs are forwarded.

Malformed IDs/files/extra fields return 400, oversize 413, missing login 401, denied roles/inactive accounts 403, missing/foreign request or absent file 404, and stale/Pending-state conflicts 409. Repeated removal of an empty Pending attachment is 404; closed mutations are 409 even without a file. Provider failures remain safe 502/504 and missing storage configuration 503.

Reference changes use the existing target-employee transaction guard plus exact old-key/Pending conditions. They commit together with FileOperation attachment/cleanup transitions. Provider calls are outside transaction retry callbacks. Failed/uncertain writes cannot delete a potentially attached candidate; stale or failed replacement preserves the old file. Cleanup failure after confirmed save/removal preserves API success and durable retry work. A missing old journal record blocks replacement/removal for reconciliation. Historical files are retained; no automatic purge was added.

Verification on 7 December: full backend suite **378 passed, 0 failed/skipped**, including **24 Leave attachment tests**. Real app middleware/JWT/multipart and local parsers are exercised with simulated database/provider calls, including replacement/removal conflicts, transaction retry/unknown acknowledgements, cleanup failures and streamed errors/disconnects. A final strict DELETE-body check also passed. No live database/provider operation or deletion was performed. True MongoDB concurrency/rollback, new-purpose Cloudinary permissions and authorized live deletion remain integration Phase 4 acceptance.

## Assets API

**File integration verification, 7 December 2026:** full suite 395 passed, 0 failed/skipped. Actual development MongoDB/Cloudinary and real cookie-authenticated HTTP requests covered PDF/PNG/JPG uploads with exact-byte private reads, owner/Admin/foreign scopes, simultaneous count/state races, transaction rollback, repair/return/reissue privacy, malformed/oversized/forged/repeated requests and refresh/logout. The run recorded 102 HTTP attempts, including intended denial responses and one reproduced/fixed live Mongoose array-validator context error; the affected upload passed after correction and a real Mongoose validator regression was added. All 111 fingerprinted preexisting business records were unchanged. Fictional test records/files and the expected tag-counter increment remain; no provider file or business record was deleted. The read-only recovery CLI passed.

The user explicitly chose to keep files: actual provider replacement/removal/deletion and cleanup retries were not executed. Their lifecycle is tested with simulated dependencies; real positional MongoDB update paths also passed inside rolled-back transactions. There is no automatic cleanup worker. Unused confirmed candidates stay recorded for any future authorized recovery. Production deployment, A-owned profile/employment work and historical Leave-calendar policy remain separate.

All paths below are relative to `/api/assets`. Employee self-service requires an active Employee account; Admin accounts use Admin operations. Bodies/queries reject unsupported fields. Services also check stored account state and ownership; never submit an actor ID to impersonate a caller.

| Method | Path | Access | Body / purpose |
|---|---|---|---|
| GET | `/categories` | Employee/Admin | Active categories; Admin-only `includeInactive=true` |
| POST | `/categories` | Admin | `{ name }` |
| PATCH | `/categories/:id` | Admin | `{ name?, isActive? }`, at least one field |
| POST | `/` | Admin | `{ name, categoryId, serialNumber? }` |
| GET | `/` | Admin | Inventory search/filter/pagination |
| PATCH | `/:id` | Admin | `{ name?, categoryId?, serialNumber? }`, at least one field |
| POST | `/:id/assignments` | Admin | `{ employeeId }`, available equipment only |
| GET | `/me` | Employee | Own current equipment |
| POST | `/requests` | Employee | `{ categoryId, description }`, one new item |
| GET | `/requests/me` | Employee | Own request history |
| GET | `/requests` | Admin | Request review list |
| POST | `/requests/:id/photos` | Pending repair/return owner | One multipart `file`: JPG/PNG up to 2 MB; maximum two photos; 201 |
| GET | `/requests/:id/photos/:photoId` | Original owner/Admin | Private retained image bytes; 200 |
| PUT | `/requests/:id/photos/:photoId` | Pending repair/return owner | Replace selected photo with multipart `file`; 200 |
| DELETE | `/requests/:id/photos/:photoId` | Pending repair/return owner | No body or empty JSON object; remove selected photo; 200 |
| PATCH | `/requests/:id/cancel` | Employee owner | No body or `{}`, Pending only |
| PATCH | `/requests/:id/decision` | Admin | `{ decision: "approved" or "rejected", remark? }`, Pending only |
| PATCH | `/requests/:id/complete` | Admin | Approved only; stored-type body below |
| POST | `/:id/requests` | Current Employee holder | `{ type: "repair" or "return", description }` |

Completion bodies: new equipment `{ "assetId": "<available matching asset ID>" }`; repair no body or `{}`; physical return receipt `{ "received": true }`. False/missing/string receipt confirmation is invalid. Approval does not reserve or assign equipment. Repair completion preserves the holder; return completion atomically closes the captured assignment, releases the item and preserves history. Reissue creates a new assignment. MongoDB transaction support is required; there is no partial-success fallback.

Photo writes return `{ success, message, data: { photos } }`. Each permitted photo is `{ _id, mimeType, sizeBytes, uploadedAt, url }`, with an authorized backend URL and no private locator/provider response. Core request views include safe `photos`, defaulting to an empty array. New-equipment/inventory photos are unsupported. No query/text fields are accepted on file routes. Closed requests retain read-only evidence for the original owner/Admin; later equipment holders cannot read previous photos. Invalid inputs are 400, oversized files 413, foreign/missing parent/photo 404, and state/count/stale conflicts 409. Repeated Pending removal is 404; closed mutations are 409. Photo replacement preserves its local ID and other photos. Provider streaming uses safe headers and bounded error/disconnect handling. Reference/journal transactions and exact database predicates protect races; provider I/O stays outside retries. Explicit Query context is required for Mongoose's atomic photo-array validators. Cleanup failure after a confirmed mutation preserves success and durable retry work.

Lists use `page=1`, `limit=20` (maximum 100). Inventory supports literal case-insensitive `search` over name/tag/serial, `categoryId`, `assignmentStatus=available|assigned`, and current-holder `employeeId`; available plus employee filter is invalid. Request lists support `type=new|repair|return`, status and category; Admin may additionally filter employee. An omitted request type includes all three. Own-equipment queries accept only page/limit.

Category names are whitespace-normalized, maximum 100 characters and unique ignoring case, including inactive records. Asset names are normalized, maximum 200; optional serial is trimmed, maximum 200, nullable and not globally unique. Tags are server-generated immutable `AST-000001` sequences with a unique index; failed insertions may leave gaps. New category selections must be active, while existing request/assignment references remain readable after deactivation. Description and supplied remarks are trimmed, nonblank and maximum 1,000; rejection requires a remark. Serial `null` clears it on metadata PATCH.

One Pending/Approved new request per employee/category and one Pending/Approved repair-or-return request per asset are enforced by database indexes. Conditional state updates and transaction guards prevent repeated effects or two current holders. Completed history retains original asset/assignment links. Private account fields and `__v` are excluded from responses.

Responses use `{ success, message, data }`, plus pagination for lists. Invalid input is `400`, missing login `401`, denied roles/account state `403`, missing or private foreign records `404`, state/ownership/duplicate conflicts `409`, and unusable required indexes `503`; unexpected failures remain errors. Decisions/cancellations read category labels before saving, so a failed label read cannot save a change and then fail its response. Network loss around a database write can still make acknowledgement uncertain; check history before repeating an action. Existing transactions/conditional updates prevent duplicate side effects.

Shared interfaces and assignments are documented in `../docs/backend-contracts.md` and `../docs/backend-assignments.md`. The current root `.gitignore` does not exclude `docs/`; include intended handoff documents in a reviewed commit before teammates clone.

## Calendar API — phases 1–2

Two protected read routes are implemented: `GET /api/calendar` (current IST month, or paired inclusive `from`/`to`, max 366 dates) and `GET /api/calendar/overview` (actual IST today and the next 30 calendar dates; no query filters). Responses use the normal JSON envelope and `Cache-Control: no-store`.

Month data contains `period`, `today` and all requested `days`. Each day includes safe employee names/types, `onLeaveCount`, holiday records and a boolean `officeClosed`. Overview contains a `today` day object and `upcoming: { from, to, employeeCount, days }`. Upcoming counts distinct people across the window; it does not count requests or imply attendance. Employees see active coworkers across companies; Admin can additionally see disabled employee history. No private Leave details are shared.

The existing Employee/Leave/Holiday sources share a read-only snapshot transaction. Limits reject excessive audiences/requests/expanded dates/holidays/output with 413 rather than returning incomplete totals. See `../docs/backend-contracts.md` for the exact bounds. This adds no collection or package.

Latest Calendar verification, 9 December: the user-authorized reconciliation of three exact retained Reports QA records resolved the Admin overview blocker. Saved fixture evidence and a three-day total over exactly three dates established the date set; only those calendar snapshots were added, with current reconstruction timestamps. Counts/status/history/files stayed intact; only the three QA holders' transaction-guard versions advanced. All other inspected records were preserved. Actual employee/Admin current-month and Today/Upcoming reads return 200, and Admin partial Reports allocate the verified two days. 83 focused Calendar/Reports tests and 60 real checks passed after this data-only repair. No application validation change, deletion, SMTP/provider call or global worker. Unverifiable multi-day history still returns 409. Earlier full-suite acceptance (579 tests after asset recovery) and Calendar lifecycle/concurrency proof remain separate; deployment and wider historical migration are not implied complete.

## Common startup problems

- **Invalid environment configuration:** check the setting names shown in the error and your `.env` values.
- **MongoDB connection failed:** check the URI, database credentials, Atlas network access, and connectivity.
- **Server failed to start:** check whether another process already uses the configured port.

Run commands from `server/`. Configuration resolves `.env` relative to the server files, so startup does not depend on the terminal's environment-file lookup path.
