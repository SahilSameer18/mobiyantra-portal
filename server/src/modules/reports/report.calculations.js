import { AppError } from "../../utils/AppError.js";

// Rows already contain authoritative Leave day allocations; only display grouping lives here.
export const calculateReportStatistics = ({ rows, from, to }) => {
  const months = [];
  const [firstYear, firstMonth] = from.slice(0, 7).split("-").map(Number);
  const [lastYear, lastMonth] = to.slice(0, 7).split("-").map(Number);
  for (let index = firstYear * 12 + firstMonth - 1; index <= lastYear * 12 + lastMonth - 1; index++) {
    const year = Math.floor(index / 12), month = index % 12 + 1;
    months.push({
      month: `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`,
      totalRequests: 0,
      pending: 0,
      approved: 0,
      rejected: 0,
      cancelled: 0,
    });
  }
  const byMonth = new Map(months.map((item) => [item.month, item]));
  const summary = {
    totalRequests: rows.length,
    pending: 0,
    approved: 0,
    rejected: 0,
    cancelled: 0,
    paidApprovedDays: 0,
    permissionApprovedDays: 0,
  };
  for (const row of rows) {
    // Each overlapping request has one bucket, even when it spans multiple months.
    const bucket = byMonth.get(
      (row.startDate > from ? row.startDate : from).slice(0, 7),
    );
    if (
      !bucket ||
      !["pending", "approved", "rejected", "cancelled"].includes(row.status) ||
      !["paid", "permission"].includes(row.type)
    ) {
      throw new AppError("Report source records need reconciliation", 409);
    }
    bucket.totalRequests++;
    bucket[row.status]++;
    summary[row.status]++;
    const key =
      row.type === "paid" ? "paidApprovedDays" : "permissionApprovedDays";
    summary[key] += row.approvedWorkingDaysInPeriod;
    if (!Number.isSafeInteger(summary[key]) || summary[key] < 0) {
      throw new AppError("Report day totals need reconciliation", 409);
    }
  }
  const totalDays = summary.paidApprovedDays + summary.permissionApprovedDays;
  if (!Number.isSafeInteger(totalDays))
    throw new AppError("Report day totals need reconciliation", 409);
  // Round once and derive the complement so displayed shares sum to exactly 100.
  const paidPercent = totalDays
    ? Math.round((summary.paidApprovedDays / totalDays) * 10000) / 100
    : null;
  return {
    summary,
    charts: {
      requestGrouping: "first_overlapping_month",
      monthlyRequests: months.map(({ month: key, totalRequests }) => ({
        month: key,
        totalRequests,
      })),
      monthlyStatuses: months.map(({ totalRequests, ...item }) => item),
      leaveTypeUsage: {
        unit: "working_days",
        totalDays,
        items: [
          {
            type: "paid",
            days: summary.paidApprovedDays,
            percentage: paidPercent,
          },
          {
            type: "permission",
            days: summary.permissionApprovedDays,
            percentage: totalDays
              ? Math.round((100 - paidPercent) * 100) / 100
              : null,
          },
        ],
      },
    },
  };
};
