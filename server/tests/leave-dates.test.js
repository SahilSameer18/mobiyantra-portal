import assert from "node:assert/strict";
import test from "node:test";
import { getTodayIST, isDateOnly } from "../src/utils/dates.js";
import { validateLeaveDates } from "../src/modules/leave/leave.dates.js";
import { AppError } from "../src/utils/AppError.js";

const now = new Date("2026-11-27T10:00:00.000Z");

test("IST date changes at 18:30 UTC, including year boundaries", () => {
  assert.equal(getTodayIST(new Date("2026-11-27T18:29:59.999Z")), "2026-11-27");
  assert.equal(getTodayIST(new Date("2026-11-27T18:30:00.000Z")), "2026-11-28");
  assert.equal(getTodayIST(new Date("2026-12-31T18:30:00.000Z")), "2027-01-01");
});

test("date validation handles leap years and rejects impossible or non-date inputs", () => {
  assert.equal(isDateOnly("2028-02-29"), true);
  for (const value of ["2026-02-29", "2026-02-30", "2026-13-01", "2026-1-01", "27/11/2026", "2026-11-27T00:00:00Z", "", null, undefined, 20261127]) {
    assert.equal(isDateOnly(value), false);
  }
});

test("future single-day and Monday/Friday ranges pass date validation", () => {
  assert.doesNotThrow(() => validateLeaveDates({ startDate: "2026-11-30", endDate: "2026-11-30" }, now));
  assert.doesNotThrow(() => validateLeaveDates({ startDate: "2026-12-03", endDate: "2026-12-04" }, now));
});

test("invalid, past, same-day, and reversed ranges fail as application errors", () => {
  for (const range of [
    {},
    { startDate: "2026-02-30", endDate: "2026-12-01" },
    { startDate: "2026-12-01", endDate: "invalid" },
    { startDate: "2026-11-26", endDate: "2026-11-28" },
    { startDate: "2026-11-27", endDate: "2026-11-28" },
    { startDate: "2026-12-02", endDate: "2026-12-01" },
  ]) {
    assert.throws(() => validateLeaveDates(range, now),
      (error) => error instanceof AppError && error.statusCode === 400);
  }
});

test("future-only validation uses IST today rather than the UTC date", () => {
  const indiaMidnight = new Date("2026-11-27T18:30:00.000Z");
  assert.throws(() => validateLeaveDates({ startDate: "2026-11-28", endDate: "2026-11-28" }, indiaMidnight));
  assert.doesNotThrow(() => validateLeaveDates({ startDate: "2026-11-29", endDate: "2026-11-29" }, indiaMidnight));
});
