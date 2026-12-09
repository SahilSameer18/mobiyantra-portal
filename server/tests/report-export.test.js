import assert from 'node:assert/strict';
import test from 'node:test';
import { createReportCsv, REPORT_CSV_HEADERS, REPORT_CSV_MAX_BYTES } from '../src/modules/reports/report.csv.js';
import { parseReportExportQuery } from '../src/modules/reports/report.validation.js';
import { parseCsv } from './helpers/csv.js';

const report = () => ({ employee: { _id: '100000000000000000000001', fullName: 'Fictional Employee' },
  period: { from: '2028-02-01', to: '2028-02-29', timezone: 'Asia/Kolkata' },
  generatedAt: '2028-02-20T06:00:00.000Z', filters: { type: null, status: null },
  rows: [{ _id: '500000000000000000000001', type: 'paid', status: 'approved',
    startDate: '2028-01-31', endDate: '2028-02-02', requestWorkingDays: 3, approvedWorkingDaysInPeriod: 2,
    appliedAt: '2027-12-31T18:30:00.000Z', reason: 'PRIVATE REASON', __v: 7 }],
});

test('CSV columns/bytes/timezones are explicit and private fields are not exported', () => {
  const buffer = createReportCsv(report());
  assert.deepEqual([...buffer.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const parsed = parseCsv(buffer.toString('utf8'));
  assert.deepEqual(parsed.headers, REPORT_CSV_HEADERS);
  assert.equal(parsed.rows[0]['Applied At (IST)'], '2028-01-01 00:00:00 +05:30');
  assert.equal(parsed.rows[0]['Generated At (UTC)'], report().generatedAt);
  assert.equal(parsed.rows[0]['Start Date'], '2028-01-31');
  assert.equal(parsed.rows[0]['End Date'], '2028-02-02');
  assert.equal(parsed.rows[0]['Request Working Days'], '3');
  assert.equal(parsed.rows[0]['Approved Working Days In Period'], '2');
  assert.equal(parsed.rows[0]['Type Filter'], 'All');
  assert.ok(!buffer.toString().includes('PRIVATE'));
  assert.ok(buffer.toString().endsWith('\r\n'));
});

test('CSV preserves Unicode, commas, quotes and multiline names', () => {
  const data = report(); data.employee.fullName = 'नाम, "Fictional"\r\nSecond line';
  assert.equal(parseCsv(createReportCsv(data).toString()).rows[0]['Employee Name'], data.employee.fullName);
});

test('formula-looking text is neutralized even after Unicode whitespace/ASCII controls', () => {
  for (const name of ['=1+1', '+SUM(1)', '-1+1', '@SUM(1)', ' \t=1+1', '\r\n+1', '\u0000=1', '\u2003@SUM(1)']) {
    const data = report(); data.employee.fullName = name;
    assert.equal(parseCsv(createReportCsv(data).toString()).rows[0]['Employee Name'], "'" + name);
  }
});

test('export validation rejects pagination, repeated/unknown fields and identity overrides', () => {
  assert.deepEqual(parseReportExportQuery({ type: 'paid', status: 'approved' }), { type: 'paid', status: 'approved' });
  for (const input of [null, [], { page: '1' }, { limit: '20' }, { employeeId: '100000000000000000000001' },
    { format: 'pdf' }, { type: ['paid'] }, { type: { $ne: 'paid' } }]) {
    assert.throws(() => parseReportExportQuery(input), error => error.statusCode === 400);
  }
});

test('CSV byte bound includes UTF-8 BOM/header and accepts exactly 10 MiB without truncation', () => {
  const data = report(); data.employee.fullName = 'A';
  const baseBytes = createReportCsv(data).length;
  data.employee.fullName = 'A'.repeat(REPORT_CSV_MAX_BYTES - baseBytes + 1);
  assert.equal(createReportCsv(data).length, REPORT_CSV_MAX_BYTES);
  data.employee.fullName += 'A';
  assert.throws(() => createReportCsv(data), error => error.statusCode === 413);
});

test('CSV byte bounds count Unicode bytes, not character count', () => {
  const data = report(); data.employee.fullName = '界'.repeat(Math.ceil(REPORT_CSV_MAX_BYTES / 3));
  assert.throws(() => createReportCsv(data), error => error.statusCode === 413);
});
