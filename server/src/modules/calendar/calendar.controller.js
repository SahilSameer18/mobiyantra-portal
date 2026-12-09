import { getCalendar, getCalendarOverview } from './calendar.service.js';

export const readCalendar = async (req, res) => {
  const data = await getCalendar({ viewerId: req.user.id, query: req.query });
  res.json({ success: true, message: 'Calendar retrieved', data });
};

export const readCalendarOverview = async (req, res) => {
  const data = await getCalendarOverview({ viewerId: req.user.id, query: req.query });
  res.json({ success: true, message: 'Calendar overview retrieved', data });
};
