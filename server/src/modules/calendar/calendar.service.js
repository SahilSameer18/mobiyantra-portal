import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError.js';
import { getTodayIST } from '../../utils/dates.js';
import { listCalendarLeave } from '../leave/leave.service.js';
import { listHolidays } from '../holidays/holiday.service.js';
import { parseCalendarQuery, parseCalendarOverviewQuery } from './calendar.validation.js';

const DAY_MS = 86400000;
const addDays = (date, count) => new Date(Date.parse(date + 'T00:00:00.000Z') + count * DAY_MS).toISOString().slice(0, 10);

// All source reads share one snapshot, including the audience authorization.
const readDays = range => mongoose.connection.transaction(async session => {
  const entries = await listCalendarLeave(range, { session, maxEmployees: 5000, maxRequests: 5000, maxEntries: 10000 });
  const holidays = await listHolidays({ from: range.from, to: range.to }, { session, maxRows: 1000 });
  const days = new Map();
  for (let date = range.from; date <= range.to; date = addDays(date, 1)) {
    days.set(date, { date, onLeaveCount: 0, leave: [], holidays: [], officeClosed: false });
    if (date === range.to) break;
  }
  for (const entry of entries) {
    const day = days.get(entry.date);
    day.leave.push({ employee: entry.employee, type: entry.type });
    day.onLeaveCount++;
  }
  for (const holiday of holidays) {
    const day = days.get(holiday.date);
    day.holidays.push(holiday);
    // Several holiday records can describe the same office closure.
    day.officeClosed ||= holiday.officeClosed === true;
  }
  return [...days.values()];
}, { readConcern: { level: 'snapshot' }, readPreference: 'primary' });

const boundedResponse = data => {
  if (Buffer.byteLength(JSON.stringify(data), 'utf8') > 2 * 1024 * 1024) {
    throw new AppError('Calendar result is too large; select a shorter period', 413);
  }
  return data;
};

export const getCalendar = async ({ viewerId, query = {} }, { now = new Date() } = {}) => {
  const range = parseCalendarQuery(query, { now });
  const days = await readDays({ viewerId, ...range });
  return boundedResponse({ period: { ...range, timezone: 'Asia/Kolkata' }, today: getTodayIST(now), days });
};

export const getCalendarOverview = async ({ viewerId, query = {} }, { now = new Date() } = {}) => {
  parseCalendarOverviewQuery(query);
  const today = getTodayIST(now);
  const from = addDays(today, 1), to = addDays(today, 30);
  const days = await readDays({ viewerId, from: today, to });
  const upcomingDays = days.slice(1).filter(day => day.onLeaveCount > 0);
  const employeeCount = new Set(upcomingDays.flatMap(day => day.leave.map(entry => entry.employee._id))).size;
  return boundedResponse({ timezone: 'Asia/Kolkata', today: days[0],
    upcoming: { from, to, employeeCount, days: upcomingDays } });
};
