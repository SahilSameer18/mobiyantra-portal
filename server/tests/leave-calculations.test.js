import assert from "node:assert/strict";
import test from "node:test";
import { isWorkingDay, countWorkingDays } from "../src/utils/workingDays.js";
import { getAccruedPaidDays, calculateLeaveBalance } from "../src/modules/leave/leave.calculations.js";

const itDays = [1, 2, 3, 4, 5];
const otherDays = [1, 2, 3, 4, 5, 6];

test("IT excludes Saturday while other departments work Saturday; both exclude Sunday", () => {
  assert.equal(isWorkingDay({ date: "2026-12-05", workingDays: itDays }), false);
  assert.equal(isWorkingDay({ date: "2026-12-05", workingDays: otherDays }), true);
  assert.equal(isWorkingDay({ date: "2026-12-06", workingDays: otherDays }), false);
});

test("inclusive ranges count Monday/Friday and exclude office closures", () => {
  const range = { startDate: "2026-12-03", endDate: "2026-12-07" };
  assert.equal(countWorkingDays({ ...range, workingDays: itDays }), 3);
  assert.equal(countWorkingDays({ ...range, workingDays: otherDays }), 4);
  assert.equal(countWorkingDays({ ...range, workingDays: itDays, officeClosedDates: ["2026-12-04"] }), 2);
  assert.equal(countWorkingDays({ startDate: "2026-12-05", endDate: "2026-12-06", workingDays: itDays }), 0);
});

test("working-day counting handles leap dates and year boundaries", () => {
  assert.equal(countWorkingDays({ startDate: "2028-02-28", endDate: "2028-03-01", workingDays: itDays }), 3);
  assert.equal(countWorkingDays({ startDate: "2026-12-31", endDate: "2027-01-01", workingDays: itDays }), 2);
});

test("large date ranges use arithmetic counting without a per-date loop", () => {
  assert.equal(countWorkingDays({
    startDate: "2026-12-01", endDate: "9999-12-31",
    workingDays: [1, 2, 3, 4, 5, 6, 7],
  }), 2912109);
});

test("duplicate weekdays/closures and closures outside working dates do not change counts twice", () => {
  assert.equal(countWorkingDays({
    startDate: "2026-12-03", endDate: "2026-12-07",
    workingDays: [1, 2, 3, 4, 5, 5],
    officeClosedDates: ["2026-12-04", "2026-12-04", "2026-12-05", "2026-12-08"],
  }), 2);
});

test("arithmetic counts match a simple daily reference across all weekday schedules", () => {
  for (let mask = 0; mask < 128; mask += 1) {
    const workingDays = [1, 2, 3, 4, 5, 6, 7].filter((day) => mask & (1 << (day - 1)));
    const closures = ["2028-02-29", "2028-03-03", "2028-03-05"];
    for (const length of [1, 6, 7, 8, 29, 60]) {
      const start = new Date("2028-02-27T00:00:00.000Z");
      const end = new Date(start);
      end.setUTCDate(end.getUTCDate() + length - 1);
      let expected = 0;
      for (const current = new Date(start); current <= end; current.setUTCDate(current.getUTCDate() + 1)) {
        if (workingDays.includes(current.getUTCDay() || 7) && !closures.includes(current.toISOString().slice(0, 10))) expected += 1;
      }
      assert.equal(countWorkingDays({ startDate: "2028-02-27", endDate: end.toISOString().slice(0, 10), workingDays, officeClosedDates: closures }), expected);
    }
  }
});

test("missing joining dates have a specific configuration error", () => {
  for (const joinDate of [null, undefined, ""]) {
    assert.throws(() => getAccruedPaidDays({ joinDate, asOfDate: "2026-11-27" }),
      (error) => error.statusCode === 409 && error.message === "Employee joining date is not set yet");
  }
});

test("invalid ranges, schedules, and closure inputs are rejected", () => {
  assert.throws(() => countWorkingDays({ startDate: "2026-12-04", endDate: "2026-12-03", workingDays: itDays }));
  assert.throws(() => isWorkingDay({ date: "2026-02-30", workingDays: itDays }));
  assert.throws(() => isWorkingDay({ date: "2026-12-04", workingDays: [0, 8] }));
  assert.throws(() => isWorkingDay({ date: "2026-12-04", workingDays: itDays, officeClosedDates: ["invalid"] }));
});

test("credits start on joining and increase on following monthly firsts", () => {
  assert.equal(getAccruedPaidDays({ joinDate: "2026-09-15", asOfDate: "2026-09-14" }), 0);
  assert.equal(getAccruedPaidDays({ joinDate: "2026-09-15", asOfDate: "2026-09-15" }), 1);
  assert.equal(getAccruedPaidDays({ joinDate: "2026-09-15", asOfDate: "2026-09-30" }), 1);
  assert.equal(getAccruedPaidDays({ joinDate: "2026-09-15", asOfDate: "2026-10-01" }), 2);
  assert.equal(getAccruedPaidDays({ joinDate: "2026-09-15", asOfDate: "2026-11-01" }), 3);
  assert.equal(getAccruedPaidDays({ joinDate: "2026-11-01", asOfDate: "2026-11-01" }), 1);
  assert.equal(getAccruedPaidDays({ joinDate: "2026-12-31", asOfDate: "2027-01-01" }), 2);
});

test("carried credits do not reset annually or impose a monthly use cap", () => {
  const result = calculateLeaveBalance({ joinDate: "2025-09-15", asOfDate: "2026-11-01", paidUsedDays: 2 });
  assert.equal(result.paidAccruedDays, 15);
  assert.equal(result.paidAvailableDays, 13);
  assert.equal(result.permissionUnlimited, true);
  assert.equal(result.permissionPaid, false);
});

test("balance follows accrued minus approved paid usage", () => {
  const result = calculateLeaveBalance({ joinDate: "2026-10-15", asOfDate: "2026-11-27", paidUsedDays: 1 });
  assert.equal(result.paidAccruedDays, 2);
  assert.equal(result.paidUsedDays, 1);
  assert.equal(result.paidAvailableDays, 1);
});

test("missing history, invalid dates, fractional usage, and inconsistent negative balances fail", () => {
  for (const paidUsedDays of [undefined, null, -1, 0.5]) {
    assert.throws(() => calculateLeaveBalance({ joinDate: "2026-10-15", asOfDate: "2026-11-27", paidUsedDays }));
  }
  assert.throws(() => getAccruedPaidDays({ joinDate: "2026-02-30", asOfDate: "2026-11-27" }));
  assert.throws(() => calculateLeaveBalance({ joinDate: "2026-11-15", asOfDate: "2026-11-27", paidUsedDays: 2 }),
    (error) => error.statusCode === 409);
});
