import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import { Employee } from "../src/modules/employees/employee.model.js";
import { Leave } from "../src/modules/leave/leave.model.js";
import { getMyMonthlyUsage } from "../src/modules/leave/leave.service.js";
import { calculateMonthlyUsage } from "../src/modules/leave/leave.calculations.js";
import { parseLeaveUsageQuery } from "../src/modules/leave/leave.validation.js";
import { getTodayIST } from "../src/utils/dates.js";

const employeeId = "100000000000000000000001";
const departmentId = "300000000000000000000001";
const workingDays = [1, 2, 3, 4, 5];

test("usage year defaults to IST and rejects invalid/extra filters", () => {
  assert.equal(parseLeaveUsageQuery(), Number(getTodayIST().slice(0, 4)));
  assert.equal(parseLeaveUsageQuery({ year: "2026" }), 2026);
  for (const query of [{ year: "" }, { year: "0" }, { year: "10000" }, { year: "2026.5" }, { year: ["2026"] }, { employeeId }]) {
    assert.throws(() => parseLeaveUsageQuery(query), (error) => error.statusCode === 400);
  }
});

test("empty usage returns twelve ordered zero months", () => {
  const result = calculateMonthlyUsage({ year: 2026, requests: [] });
  assert.equal(result.months.length, 12);
  assert.deepEqual(result.months.map((month) => month.month), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(result.totalPaidApprovedDays, 0);
});

test("same-month requests preserve approved counts without a calendar lookup", () => {
  const result = calculateMonthlyUsage({ year: 2026, requests: [
    { startDate: "2026-11-03", endDate: "2026-11-04", days: 2 },
    { startDate: "2026-11-05", endDate: "2026-11-05", days: 1 },
    { startDate: "2027-01-04", endDate: "2027-01-04", days: 1 },
  ] });
  assert.equal(result.months[10].paidApprovedDays, 3);
  assert.equal(result.totalPaidApprovedDays, 3);
});

test("cross-year usage splits actual working days and excludes closures", () => {
  const input = {
    requests: [{ startDate: "2026-12-30", endDate: "2027-01-04", days: 3 }],
    workingDays, officeClosedDates: ["2027-01-01"],
  };
  assert.equal(calculateMonthlyUsage({ ...input, year: 2026 }).months[11].paidApprovedDays, 2);
  assert.equal(calculateMonthlyUsage({ ...input, year: 2027 }).months[0].paidApprovedDays, 1);
});

test("leap-day and weekend month intersections are counted correctly", () => {
  const leap = calculateMonthlyUsage({ year: 2028, workingDays,
    requests: [{ startDate: "2028-02-28", endDate: "2028-03-01", days: 3 }] });
  assert.equal(leap.months[1].paidApprovedDays, 2);
  assert.equal(leap.months[2].paidApprovedDays, 1);
  const weekend = calculateMonthlyUsage({ year: 2027, workingDays,
    requests: [{ startDate: "2027-01-30", endDate: "2027-02-01", days: 1 }] });
  assert.equal(weekend.months[0].paidApprovedDays, 0);
  assert.equal(weekend.months[1].paidApprovedDays, 1);
});

test("inconsistent calendars and malformed approved records require reconciliation", () => {
  assert.throws(() => calculateMonthlyUsage({ year: 2026, workingDays,
    requests: [{ startDate: "2026-12-30", endDate: "2027-01-04", days: 99 }] }),
    (error) => error.statusCode === 409);
  assert.throws(() => calculateMonthlyUsage({ year: 2026,
    requests: [{ startDate: "2026-02-30", endDate: "2026-03-01", days: 1 }] }),
    (error) => error.statusCode === 409);
  assert.equal(calculateMonthlyUsage({ year: 9999, requests: [] }).months.length, 12);
});

test("usage service queries only own Approved Paid Leave overlapping the selected year", async (t) => {
  t.mock.method(Employee, "findById", (id) => {
    assert.equal(id, employeeId);
    return { select: async () => ({ role: "employee", status: "active", department: departmentId }) };
  });
  t.mock.method(Leave, "find", (filter) => {
    assert.deepEqual(filter, { employeeId, type: "paid", status: "approved",
      startDate: { $lte: "2026-12-31" }, endDate: { $gte: "2026-01-01" } });
    return { select: async () => [{ startDate: "2026-11-03", endDate: "2026-11-04", days: 2 }] };
  });
  const result = await getMyMonthlyUsage({ employeeId, query: { year: "2026" } });
  assert.equal(result.months[10].paidApprovedDays, 2);
  assert.equal(result.totalPaidApprovedDays, 2);
});

test("cross-month service loads closure data and fails closed if calendar setup is missing", async (t) => {
  t.mock.method(Employee, "findById", () => ({ select: async () => ({ role: "employee", status: "active", department: departmentId }) }));
  t.mock.method(Leave, "find", () => ({ select: async () => [{ startDate: "2026-12-30", endDate: "2027-01-04", days: 3 }] }));
  const previousDepartment = mongoose.models.Department;
  const previousHoliday = mongoose.models.Holiday;
  t.after(() => {
    if (previousDepartment) mongoose.models.Department = previousDepartment;
    else delete mongoose.models.Department;
    if (previousHoliday) mongoose.models.Holiday = previousHoliday;
    else delete mongoose.models.Holiday;
  });
  mongoose.models.Department = { findById: (id) => {
    assert.equal(id, departmentId);
    return { select: async () => ({ workingDays }) };
  } };
  mongoose.models.Holiday = { find: (filter) => {
    assert.deepEqual(filter, { officeClosed: true, date: { $gte: "2026-12-30", $lte: "2027-01-04" } });
    return { select: async () => [{ date: "2027-01-01" }] };
  } };
  assert.equal((await getMyMonthlyUsage({ employeeId, query: { year: "2026" } })).totalPaidApprovedDays, 2);
  delete mongoose.models.Holiday;
  await assert.rejects(getMyMonthlyUsage({ employeeId, query: { year: "2026" } }), (error) => error.statusCode === 503);
});

test("inactive accounts are denied and database failures do not become zero usage", async (t) => {
  t.mock.method(Employee, "findById", () => ({ select: async () => ({ role: "employee", status: "disabled" }) }));
  await assert.rejects(getMyMonthlyUsage({ employeeId }), (error) => error.statusCode === 403);
  await assert.rejects(getMyMonthlyUsage({ employeeId: "invalid" }), (error) => error.statusCode === 400);
  t.mock.method(Employee, "findById", () => ({ select: async () => ({ role: "employee", status: "active" }) }));
  const failure = new Error("Simulated outage");
  t.mock.method(Leave, "find", () => ({ select: async () => { throw failure; } }));
  await assert.rejects(getMyMonthlyUsage({ employeeId }), (error) => error === failure);
});
