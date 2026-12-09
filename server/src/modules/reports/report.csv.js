import { AppError } from '../../utils/AppError.js';

export const REPORT_CSV_MAX_BYTES = 10 * 1024 * 1024;
export const REPORT_CSV_HEADERS = [
  'Employee ID', 'Employee Name', 'Report From', 'Report To', 'Report Timezone',
  'Generated At (UTC)', 'Type Filter', 'Status Filter', 'Request ID', 'Leave Type',
  'Status', 'Start Date', 'End Date', 'Request Working Days',
  'Approved Working Days In Period', 'Applied At (IST)',
];
const appliedFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const formatAppliedAt = value => {
  const parts = Object.fromEntries(appliedFormatter.formatToParts(new Date(value)).map(part => [part.type, part.value]));
  return `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} +05:30`;
};

const cell = value => {
  let text = String(value);
  // CSV quoting alone does not stop Excel formulas. Inspect past leading spaces,
  // Unicode whitespace and ASCII controls before prefixing dangerous text.
  if (/^[\s\u0000-\u001f\u007f]*[=+\-@]/u.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
};

// Build completely before attachment headers are sent. No partial/truncated file.
export const createReportCsv = report => {
  const chunks = ['\uFEFF'];
  let bytes = Buffer.byteLength(chunks[0], 'utf8');
  const append = values => {
    const line = values.map(cell).join(',') + '\r\n';
    bytes += Buffer.byteLength(line, 'utf8');
    if (bytes > REPORT_CSV_MAX_BYTES) {
      throw new AppError('CSV is too large; choose a narrower period or filters', 413);
    }
    chunks.push(line);
  };
  append(REPORT_CSV_HEADERS);
  for (const row of report.rows) {
    append([
      report.employee._id, report.employee.fullName, report.period.from, report.period.to,
      report.period.timezone, report.generatedAt, report.filters.type ?? 'All', report.filters.status ?? 'All',
      row._id, row.type === 'paid' ? 'Paid' : 'Permission', row.status, row.startDate, row.endDate,
      row.requestWorkingDays, row.approvedWorkingDaysInPeriod, formatAppliedAt(row.appliedAt),
    ]);
  }
  return Buffer.from(chunks.join(''), 'utf8');
};
