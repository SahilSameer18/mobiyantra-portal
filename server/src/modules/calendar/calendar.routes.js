import { Router } from 'express';
import { readCalendar, readCalendarOverview } from './calendar.controller.js';

export const calendarRouter = Router();

// GET /api/calendar: active employees/Admin read permitted Leave and holidays by date.
calendarRouter.get('/', readCalendar);

// GET /api/calendar/overview: active employees/Admin read today's and upcoming Leave.
calendarRouter.get('/overview', readCalendarOverview);
