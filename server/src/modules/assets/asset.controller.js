import { listAssetCategories, createAssetCategory, updateAssetCategory } from "./asset.service.js";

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
