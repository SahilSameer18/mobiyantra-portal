# Holidays API

Implemented: shared holiday list and Admin create/edit/delete APIs. One calendar applies to all four companies. Real Auth/app integration and holiday notifications remain pending.

## Files

| File | Responsibility |
|---|---|
| `holiday.model.js` | Registered `Holiday` model, calendar-date validation, date ordering index |
| `holiday.validation.js` | Strict request body and date-range query validation |
| `holiday.service.js` | Stored account checks, list/create/update/delete, safe response fields |
| `holiday.controller.js` | Actor from `req.user.id`; HTTP response envelopes |
| `holiday.routes.js` | Employee/Admin list and Admin-only create/edit/delete routes, with comments |
| `../../../tests/holiday.test.js` | Model, validation, service, permission, closure-counting, and HTTP tests |

## GET /api/holidays

Access: active Employee or active Admin. Both the context role and stored account status/role are checked.

Optional query parameters:

- `from`: valid `YYYY-MM-DD`, inclusive lower bound.
- `to`: valid `YYYY-MM-DD`, inclusive upper bound.

Both omitted returns all holiday records, ordered by date ascending and `_id` ascending. A single bound is allowed. Reversed ranges, invalid dates, repeated parameters/arrays, objects, and unknown keys return `400`. No pagination/year/search parameters are implemented. Month/year grouping belongs to the frontend.

Response: `200`, `{ success: true, message: "Holidays retrieved", data: [...] }`. A valid empty list is `[]`. Each record contains `_id`, `name`, `date`, `category`, and `officeClosed`, without `__v` or internal metadata.

## POST /api/holidays

Access: active Admin only; an Employee cannot create holidays even with an Admin role claimed in stale context.

```json
{
  "name": "Example holiday",
  "date": "2026-12-25",
  "category": "Festival",
  "officeClosed": true
}
```

- `name`: required string, trimmed, 1–200 characters.
- `date`: required real calendar date; stored as `YYYY-MM-DD` without a timezone shift. No future-only restriction is imposed on calendar setup.
- `category`: optional string, trimmed, 1–100 characters when supplied; omitted/null returns `null`. Category labels are text, such as National or Festival, rather than a fixed enum.
- `officeClosed`: required explicit Boolean. String `"false"` and number `0` are not accepted as Boolean substitutes.
- Unknown body fields, including IDs, company scopes, and internal metadata, are rejected.

Response: `201`, `{ success: true, message: "Holiday created", data: {...} }`, using the same five response fields as the list.

Different holidays may share a date; the date index is not unique. A listing with `officeClosed: false` is not a closure. Consumers pass only closure dates to the shared working-day helper, which counts repeated dates once.

## PATCH /api/holidays/:id

Access: active Admin only, verified against the stored account. Supply at least one of `name`, `date`, `category`, or `officeClosed`; each follows the same validation/length rules as creation. Unknown fields, invalid IDs/dates, empty bodies, arrays, and string substitutes for Boolean values return `400`.

```json
{
  "name": "Updated holiday name",
  "officeClosed": false
}
```

Only supplied fields change. Omitting category preserves it; `category: null` clears it. `officeClosed: false` is a valid update. Valid past dates and dates shared by another holiday are allowed.

Response: `200`, `{ success: true, message: "Holiday updated", data: {...} }`, containing the same five safe fields as the list. A missing record returns `404`. The update uses `$set` with database validation enabled.

## DELETE /api/holidays/:id

Access: active Admin only. No request body is needed. Invalid IDs return `400`; missing/already-deleted records return `404`.

Response: `200`, `{ success: true, message: "Holiday deleted", data: { _id } }`. Delete removes only the selected record. Other holidays on that date remain; if another record still marks the date closed, it remains a closed day.

As requested, existing Pending/Approved Leave does not block holiday editing/deletion. These operations do not query or mutate Leave and do not recalculate stored request day counts. The existing cross-month Leave usage calculation still reads the current holiday calendar: changes can cause a reconciliation conflict, or alter month allocation if the total stays equal. Preserving historical monthly breakdowns requires a separate confirmed policy/implementation; these APIs do not claim to solve that.

## Integration

`listHolidays({ from, to })` is an internal validated calendar source, not another HTTP endpoint. It returns ordinary listings and closures; consumers explicitly inspect `officeClosed`. It does not provide public access or replace the caller's operation-level authorization.

Importing this module's service/router registers the named `Holiday` model expected by Leave. Leave's existing closure queries use `date` and `officeClosed: true`. The real Department source remains a separate dependency.

The router is deliberately not mounted in `app.js` while A's Auth implementation is unfinished. Integration must mount `holidayRouter` at `/api/holidays` after real authentication and before the error handlers. Context guards alone do not authenticate cookies/JWTs; test-only actors never become production middleware.

Run `npm test` from the server directory. Last full backend suite: **168 tests passed**, with 0 failures/skips. Coverage includes partial edits, category clearing, invalid/empty updates, authorization, safe responses, missing/repeated deletion, same-date record isolation, database failures, and unchanged Leave records. Database queries and HTTP identities are mocked; actual MongoDB/index and JWT integration must be verified later. No new packages are required.

## Remaining work

- Historical monthly Leave calculation behavior after calendar changes remains unresolved, as described above.
- Holiday-added/tomorrow alerts belong to Notifications, implemented last.
- No automatic annual recurrence or import of old portal dates as future company policy.
