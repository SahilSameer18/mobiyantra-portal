import { createOption, deleteOption, listActiveOptions, updateOption } from './organizations.service.js';
import { validateOptionCreate, validateOptionId, validateOptionUpdate } from './organizations.validation.js';

export function getOptions(model) {
  return async (req, res) => {
    const data = await listActiveOptions(model);
    res.json({ success: true, message: 'Organization options retrieved', data });
  };
}

export function createOrganizationOption(model) {
  return async (req, res) => {
    const data = await createOption(model, validateOptionCreate(model, req.body));
    res.status(201).json({ success: true, message: 'Organization option created', data });
  };
}

export function updateOrganizationOption(model) {
  return async (req, res) => {
    const { id } = req.params;
    const data = await updateOption(model, id, validateOptionUpdate(model, id, req.body));
    res.json({ success: true, message: 'Organization option updated', data });
  };
}

export function deleteOrganizationOption(model) {
  return async (req, res) => {
    await deleteOption(model, validateOptionId(req.params.id));
    res.json({ success: true, message: 'Organization option deleted' });
  };
}
