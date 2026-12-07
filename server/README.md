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

- `GET /api/employees/me` returns the signed-in employee's profile, including organization labels as `{ _id, name }`, joining date, and `workMode: "office"`. The response uses `profilePhoto: null` until photo storage is available.
- `PATCH /api/employees/me` accepts any nonempty subset of `fullName`, `phone`, `dateOfBirth`, `gender`, `department`, and `designation`. It returns the updated profile. Send a 10-digit phone string and a DOB in `YYYY-MM-DD` format. Send active department and designation IDs from the organization dropdown endpoints. Both assignments can be saved in one request.

Both routes use the active Employee session cookie. Department and designation changes apply immediately. Company and joining date are managed separately. Leave calculations that read the current department will use its current schedule.

## Password recovery

Configure `SMTP_HOST`, `SMTP_PORT`, and `SMTP_FROM` in the backend environment. Set both `SMTP_USER` and `SMTP_PASSWORD` if your relay requires authentication. Recovery uses the email the employee entered during signup.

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

## Current stage

Implemented: health check, automatic organization lookup initialization, Admin organization maintenance, public signup, Admin registration approval, own employee profile, active-account login, current session lookup, refresh, logout, and password recovery APIs.

Pending: employee directory and Admin employment updates, attendance and corrections, holidays, leave and balance accounting, dashboard, calendar, reports, assets, payslips, notifications, file storage and scheduled jobs. Leave approval email is part of the future leave workflow.

Shared interfaces and assignments are documented in `../docs/backend-contracts.md` and `../docs/backend-assignments.md`. The current root `.gitignore` does not exclude `docs/`; include intended handoff documents in a reviewed commit before teammates clone.

## Common startup problems

- **Invalid environment configuration:** check the setting names shown in the error and your `.env` values.
- **MongoDB connection failed:** check the URI, database credentials, Atlas network access, and connectivity.
- **Server failed to start:** check whether another process already uses the configured port.

Run commands from `server/`. Configuration resolves `.env` relative to the server files, so startup does not depend on the terminal's environment-file lookup path.
