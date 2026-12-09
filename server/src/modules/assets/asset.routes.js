import { Router } from "express";
import { requireAdmin } from "../../middlewares/authenticate.js";
import { createSingleFileUpload } from '../../middlewares/upload.js';
import {
  getCategories, addCategory, editCategory, addAsset, getAssets, editAsset, addAssignment, getOwnAssets,
  addEquipmentRequest, getOwnRequests, getRequests, cancelEquipmentRequest, decideEquipmentRequest, completeEquipmentRequest,
  addAssignedAssetRequest, receiveAsset,
  requireWritablePhoto, uploadRequestPhoto, downloadRequestPhoto, deleteRequestPhoto,
} from "./asset.controller.js";

export const assetRouter = Router();

// app.js authenticates once before this router; services enforce stored account rules.
// GET /api/assets/categories: active Employee/Admin lists permitted categories.
assetRouter.get("/categories", getCategories);

// POST /api/assets/categories: Admin creates an active category.
assetRouter.post("/categories", requireAdmin, addCategory);

// PATCH /api/assets/categories/:id: Admin renames, deactivates or reactivates a category.
assetRouter.patch("/categories/:id", requireAdmin, editCategory);

// GET /api/assets/me: active Employee lists only their own current equipment.
assetRouter.get("/me", getOwnAssets);

// POST /api/assets/requests: active Employee requests one item by category.
assetRouter.post("/requests", addEquipmentRequest);

// GET /api/assets/requests/me: active Employee lists only their own request history.
assetRouter.get("/requests/me", getOwnRequests);

// GET /api/assets/requests: Admin filters and reviews equipment requests.
assetRouter.get("/requests", requireAdmin, getRequests);

// POST /api/assets/requests/:id/photos: Pending repair/return owner adds one photo, maximum two.
assetRouter.post('/requests/:id/photos', requireWritablePhoto, createSingleFileUpload('assetRequestPhoto'), uploadRequestPhoto);

// GET /api/assets/requests/:id/photos/:photoId: active original owner/Admin reads retained evidence.
assetRouter.get('/requests/:id/photos/:photoId', downloadRequestPhoto);

// PUT /api/assets/requests/:id/photos/:photoId: Pending owner replaces only the selected photo.
assetRouter.put('/requests/:id/photos/:photoId', requireWritablePhoto, createSingleFileUpload('assetRequestPhoto'), uploadRequestPhoto);

// DELETE /api/assets/requests/:id/photos/:photoId: Pending owner removes only the selected photo.
assetRouter.delete('/requests/:id/photos/:photoId', deleteRequestPhoto);

// PATCH /api/assets/requests/:id/cancel: Employee owner cancels a Pending request.
assetRouter.patch("/requests/:id/cancel", cancelEquipmentRequest);

// PATCH /api/assets/requests/:id/decision: Admin approves or rejects a Pending request.
assetRouter.patch("/requests/:id/decision", requireAdmin, decideEquipmentRequest);

// PATCH /api/assets/requests/:id/complete: Admin fulfills new requests, finishes repairs or confirms return receipt.
assetRouter.patch("/requests/:id/complete", requireAdmin, completeEquipmentRequest);

// POST /api/assets: Admin records one physical item with a server-generated tag.
assetRouter.post("/", requireAdmin, addAsset);

// GET /api/assets: Admin searches and lists inventory, including inactive category labels.
assetRouter.get("/", requireAdmin, getAssets);

// POST /api/assets/:id/assignments: Admin issues one available item to an active employee.
assetRouter.post("/:id/assignments", requireAdmin, addAssignment);

// POST /api/assets/:id/recover: active Admin confirms physical receipt from the current holder.
assetRouter.post("/:id/recover", requireAdmin, receiveAsset);

// POST /api/assets/:id/requests: current Employee holder requests repair or return of their equipment.
assetRouter.post("/:id/requests", addAssignedAssetRequest);

// PATCH /api/assets/:id: Admin corrects metadata; tags and assignments cannot be changed.
assetRouter.patch("/:id", requireAdmin, editAsset);
