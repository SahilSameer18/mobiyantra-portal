import { AppError } from '../../utils/AppError.js';
import {
  getOwnProfile, listEmployeeDirectory, listPendingRegistrations, readEmployeePhoto, removeOwnProfilePhoto,
  reviewRegistration, updateEmployeeEmployment, updateOwnProfile, uploadOwnProfilePhoto,
} from './employee.service.js';
import {
  validateEmployeeDirectory, validateEmployeeId, validateEmploymentUpdate,
  validateProfileUpdate, validateRegistrationDecision, validateRegistrationList,
} from './employee.validation.js';

export async function getMyProfile(req, res) {
  const data = await getOwnProfile(req.user.id);
  res.json({ success: true, message: 'Employee profile retrieved', data });
}

export async function updateMyProfile(req, res) {
  const data = await updateOwnProfile(req.user.id, validateProfileUpdate(req.body));
  res.json({ success: true, message: 'Employee profile updated', data });
}

export async function getEmployeeDirectory(req, res) {
  const result = await listEmployeeDirectory(req.user, validateEmployeeDirectory(req.query));
  res.json({ success: true, message: 'Employees retrieved', ...result });
}

export async function patchEmployeeEmployment(req, res) {
  const data = await updateEmployeeEmployment(validateEmployeeId(req.params.id), validateEmploymentUpdate(req.body));
  res.json({ success: true, message: 'Employee employment updated', data });
}

export async function getEmployeePhoto(req, res, next) {
  const id = validateEmployeeId(req.params.id);
  const abort = new AbortController();
  res.once('close', () => abort.abort());

  try {
    const { stream, mimeType, sizeBytes } = await readEmployeePhoto(id, { signal: abort.signal });
    if (res.destroyed) {
      stream.destroy();
      return;
    }
    if (stream.errored) throw stream.errored;
    const extension = mimeType === 'image/jpeg' ? 'jpg' : 'png';
    res.set({
      'Content-Type': mimeType,
      'Content-Length': String(sizeBytes),
      'Content-Disposition': `inline; filename="profile-photo.${extension}"`,
    });
    stream.once('error', (error) => {
      if (res.destroyed) return;
      if (!res.headersSent) {
        for (const header of ['Content-Type', 'Content-Length', 'Content-Disposition']) res.removeHeader(header);
      }
      next(error);
    });
    stream.pipe(res);
  } catch (error) {
    if (!res.destroyed) next(error);
  }
}

export async function putMyProfilePhoto(req, res) {
  const abort = new AbortController();
  res.once('close', () => abort.abort());
  const data = await uploadOwnProfilePhoto(req.user.id, req.file.buffer, { signal: abort.signal });
  if (!res.destroyed) res.json({ success: true, message: 'Profile picture saved', data });
}

export async function deleteMyProfilePhoto(req, res) {
  if (Number(req.get('Content-Length')) > 0 || req.get('Transfer-Encoding')) {
    throw new AppError('Send no body when removing your profile picture', 400);
  }
  const data = await removeOwnProfilePhoto(req.user.id);
  res.json({ success: true, message: 'Profile picture removed', data });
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
