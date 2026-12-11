import { AppError } from '../../utils/AppError.js';
import { checkAssetPhotoAccess, saveAssetPhoto, removeAssetPhoto, readAssetPhoto } from './asset-photo.service.js';
import {
  listAssetCategories, createAssetCategory, updateAssetCategory,
  createAsset, listAssets, updateAsset,
  assignAsset, listOwnAssets,
  createAssetRequest, listOwnAssetRequests, listAssetRequests, cancelAssetRequest, decideAssetRequest, completeAssetRequest,
  createAssignedAssetRequest, recoverAsset,
} from "./asset.service.js";

function validatePhotoRequest(req, remove = false) {
  const hasBody = Boolean(req.get('Transfer-Encoding')) || Number(req.get('Content-Length') ?? 0) > 0;
  if (Object.keys(req.query).length || (remove && ((hasBody && req.body === undefined)
      || (req.body !== undefined && (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length))))) {
    throw new AppError('Request photo endpoints do not accept extra fields', 400);
  }
}
export const requireWritablePhoto = async (req, res, next) => {
  validatePhotoRequest(req);
  await checkAssetPhotoAccess({ actorId: req.user.id, requestId: req.params.id, photoId: req.params.photoId, write: true });
  next();
};
export const uploadRequestPhoto = async (req, res) => {
  const abort = new AbortController(); res.once('close', () => abort.abort());
  const data = await saveAssetPhoto({ actorId: req.user.id, requestId: req.params.id,
    photoId: req.params.photoId, buffer: req.uploadedFile.buffer }, { signal: abort.signal });
  if (!res.destroyed) res.status(req.params.photoId ? 200 : 201).json({ success: true, message: 'Request photo saved', data });
};
export const deleteRequestPhoto = async (req, res) => {
  validatePhotoRequest(req, true);
  const data = await removeAssetPhoto({ actorId: req.user.id, requestId: req.params.id, photoId: req.params.photoId });
  res.json({ success: true, message: 'Request photo removed', data });
};
export const downloadRequestPhoto = async (req, res, next) => {
  validatePhotoRequest(req);
  const abort = new AbortController(); res.once('close', () => abort.abort());
  try {
    const file = await readAssetPhoto({ actorId: req.user.id, requestId: req.params.id, photoId: req.params.photoId }, { signal: abort.signal });
    if (file.stream.errored) throw file.stream.errored;
    res.set({ 'Content-Type': file.mimeType, 'Content-Length': String(file.sizeBytes), 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `inline; filename="asset-photo.${file.mimeType === 'image/jpeg' ? 'jpg' : 'png'}"` });
    file.stream.once('error', error => {
      if (res.destroyed) return;
      if (!res.headersSent) for (const header of ['Content-Type', 'Content-Length', 'Content-Disposition']) res.removeHeader(header);
      next(error);
    });
    file.stream.pipe(res);
  } catch (error) { if (!res.destroyed) next(error); }
};

export const getCategories = async (req, res) => {
  const result = await listAssetCategories({ actorId: req.user.id, query: req.query });
  res.json({ success: true, message: "Asset categories retrieved", data: result.items, pagination: result.pagination });
};

export const addCategory = async (req, res) => {
  const category = await createAssetCategory({ actorId: req.user.id, input: req.body });
  res.status(201).json({ success: true, message: "Asset category created", data: category });
};

export const editCategory = async (req, res) => {
  const category = await updateAssetCategory({ actorId: req.user.id, categoryId: req.params.id, input: req.body });
  res.json({ success: true, message: "Asset category updated", data: category });
};

export const addAsset = async (req, res) => {
  const asset = await createAsset({ actorId: req.user.id, input: req.body });
  res.status(201).json({ success: true, message: "Asset created", data: asset });
};

export const getAssets = async (req, res) => {
  const result = await listAssets({ actorId: req.user.id, query: req.query });
  res.json({ success: true, message: "Assets retrieved", data: result.items, pagination: result.pagination });
};

export const editAsset = async (req, res) => {
  const asset = await updateAsset({ actorId: req.user.id, assetId: req.params.id, input: req.body });
  res.json({ success: true, message: "Asset updated", data: asset });
};

export const addAssignment = async (req, res) => {
  const asset = await assignAsset({ actorId: req.user.id, assetId: req.params.id, input: req.body });
  res.status(201).json({ success: true, message: "Asset assigned", data: asset });
};

export const receiveAsset = async (req, res) => {
  if (Object.keys(req.query).length) throw new AppError('Recovery does not accept query filters', 400);
  const data = await recoverAsset({ actorId: req.user.id, assetId: req.params.id, input: req.body });
  res.json({ success: true, message: 'Equipment received', data });
};

export const getOwnAssets = async (req, res) => {
  const result = await listOwnAssets({ actorId: req.user.id, query: req.query });
  res.json({ success: true, message: "Your assets retrieved", data: result.items, pagination: result.pagination });
};

export const addEquipmentRequest = async (req, res) => {
  const request = await createAssetRequest({ actorId: req.user.id, input: req.body });
  res.status(201).json({ success: true, message: "Equipment request created", data: request });
};

export const getOwnRequests = async (req, res) => {
  const result = await listOwnAssetRequests({ actorId: req.user.id, query: req.query });
  res.json({ success: true, message: "Your equipment requests retrieved", data: result.items, pagination: result.pagination });
};

export const getRequests = async (req, res) => {
  const result = await listAssetRequests({ actorId: req.user.id, query: req.query });
  res.json({ success: true, message: "Equipment requests retrieved", data: result.items, pagination: result.pagination });
};

export const cancelEquipmentRequest = async (req, res) => {
  const request = await cancelAssetRequest({ actorId: req.user.id, requestId: req.params.id, input: req.body });
  res.json({ success: true, message: "Equipment request cancelled", data: request });
};

export const decideEquipmentRequest = async (req, res) => {
  const request = await decideAssetRequest({ actorId: req.user.id, requestId: req.params.id, input: req.body });
  res.json({ success: true, message: "Equipment request decided", data: request });
};

export const completeEquipmentRequest = async (req, res) => {
  const request = await completeAssetRequest({ actorId: req.user.id, requestId: req.params.id, input: req.body });
  res.json({ success: true, message: "Equipment request completed", data: request });
};

export const addAssignedAssetRequest = async (req, res) => {
  const request = await createAssignedAssetRequest({ actorId: req.user.id, assetId: req.params.id, input: req.body });
  res.status(201).json({ success: true, message: request.type === "return" ? "Return request created" : "Repair request created", data: request });
};
