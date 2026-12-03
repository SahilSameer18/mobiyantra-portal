import { listActiveOptions } from './organizations.service.js';

export function getOptions(model) {
  return async (req, res) => {
    const data = await listActiveOptions(model);
    res.json({ success: true, message: 'Organization options retrieved', data });
  };
}
