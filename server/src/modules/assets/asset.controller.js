import {
  listAssetCategories, createAssetCategory, updateAssetCategory,
  createAsset, listAssets, updateAsset,
  assignAsset, listOwnAssets,
} from "./asset.service.js";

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

export const getOwnAssets = async (req, res) => {
  const result = await listOwnAssets({ actorId: req.user.id, query: req.query });
  res.json({ success: true, message: "Your assets retrieved", data: result.items, pagination: result.pagination });
};
