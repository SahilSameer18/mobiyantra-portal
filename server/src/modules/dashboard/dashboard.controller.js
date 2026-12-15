import { getDashboard } from './dashboard.service.js';

export const readDashboard = async (req, res) => {
  const data = await getDashboard({ employeeId: req.user.id, query: req.query });
  res.json({ success: true, message: 'Dashboard retrieved', data });
};

export const readDashboardWeek = async (req, res) => {
  const data = await getDashboard({ employeeId: req.user.id, query: req.query }, { weekOnly: true });
  res.json({ success: true, message: 'Dashboard week retrieved', data });
};
