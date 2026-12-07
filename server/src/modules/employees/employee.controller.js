import { getOwnProfile, listPendingRegistrations, reviewRegistration, updateOwnProfile } from './employee.service.js';
import { validateProfileUpdate, validateRegistrationDecision, validateRegistrationList } from './employee.validation.js';

export async function getMyProfile(req, res) {
  const data = await getOwnProfile(req.user.id);
  res.json({ success: true, message: 'Employee profile retrieved', data });
}

export async function updateMyProfile(req, res) {
  const data = await updateOwnProfile(req.user.id, validateProfileUpdate(req.body));
  res.json({ success: true, message: 'Employee profile updated', data });
}

// Validate request inputs here and leave status transitions to the service.
export async function getRegistrations(req, res) {
  validateRegistrationList(req.query);
  const data = await listPendingRegistrations();
  res.json({ success: true, message: 'Pending registrations retrieved', data });
}

export async function decideRegistration(req, res) {
  const { id, body } = validateRegistrationDecision(req.params.id, req.body);
  const data = await reviewRegistration(id, body);
  res.json({
    success: true,
    message: body.decision === 'approve' ? 'Registration approved' : 'Registration rejected',
    data,
  });
}
