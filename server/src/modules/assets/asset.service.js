import mongoose from "mongoose";
import { Employee } from "../employees/employee.model.js";
import { AssetCategory } from "./asset-category.model.js";
import { Asset } from "./asset.model.js";
import { AssetTagCounter } from "./asset-tag-counter.model.js";
import {
  parseCategoryInput,
  parseCategoryUpdate,
  parseCategoryQuery,
  parseAssetInput,
  parseAssetUpdate,
  parseAssetQuery,
} from "./asset.validation.js";
import { AppError } from "../../utils/AppError.js";

const checkAccount = async (actorId, adminOnly = false) => {
  if (!mongoose.isObjectIdOrHexString(actorId)) throw new AppError("Invalid account ID", 400);
  const actor = await Employee.findById(actorId).select("role status");
  if (!actor) throw new AppError("Account not found", 404);
  if (actor.status !== "active" || !["employee", "admin"].includes(actor.role)
      || (adminOnly && actor.role !== "admin")) {
    throw new AppError("Asset access is not allowed", 403);
  }
  return actor;
};

const toCategoryResponse = category => ({
  _id: category._id,
  name: category.name,
  isActive: category.isActive,
  createdAt: category.createdAt,
  updatedAt: category.updatedAt,
});

const ensureCategoryIndexes = async () => {
  try {
    await AssetCategory.init();
  } catch (error) {
    if (error.code !== 11000) throw error;
    // Like Holidays, allow index initialization to recover after duplicate cleanup.
    try {
      await AssetCategory.createIndexes();
    } catch (indexError) {
      if (indexError.code === 11000) {
        throw new AppError("Asset category changes are temporarily unavailable", 503);
      }
      throw indexError;
    }
  }
};

export const listAssetCategories = async ({ actorId, query = {} }) => {
  const actor = await checkAccount(actorId);
  const { includeInactive, page, limit } = parseCategoryQuery(query);
  if (includeInactive && actor.role !== "admin") {
    throw new AppError("Only Admin can include inactive categories", 403);
  }
  const filter = includeInactive ? {} : { isActive: true };
  const [categories, total] = await Promise.all([
    AssetCategory.find(filter).select("name isActive createdAt updatedAt")
      .collation({ locale: "en", strength: 2 }).sort({ name: 1, _id: 1 })
      .skip((page - 1) * limit).limit(limit).lean(),
    AssetCategory.countDocuments(filter),
  ]);
  return {
    items: categories.map(toCategoryResponse),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
};

export const createAssetCategory = async ({ actorId, input }) => {
  await checkAccount(actorId, true);
  const data = parseCategoryInput(input);
  await ensureCategoryIndexes();
  try {
    return toCategoryResponse(await AssetCategory.create(data));
  } catch (error) {
    if (error.code === 11000) throw new AppError("A category with this name already exists", 409);
    throw error;
  }
};

export const updateAssetCategory = async ({ actorId, categoryId, input }) => {
  await checkAccount(actorId, true);
  if (!mongoose.isObjectIdOrHexString(categoryId)) throw new AppError("Invalid category ID", 400);
  const changes = parseCategoryUpdate(input);
  await ensureCategoryIndexes();
  try {
    // Change only supplied metadata; deactivation preserves the record and its references.
    const category = await AssetCategory.findByIdAndUpdate(categoryId, { $set: changes }, {
      returnDocument: "after", runValidators: true,
    }).select("name isActive createdAt updatedAt").lean();
    if (!category) throw new AppError("Asset category not found", 404);
    return toCategoryResponse(category);
  } catch (error) {
    if (error.code === 11000) throw new AppError("A category with this name already exists", 409);
    throw error;
  }
};

const assetFields = "assetTag name categoryId serialNumber createdAt updatedAt";
const toAssetResponse = (asset, category) => ({
  _id: asset._id,
  assetTag: asset.assetTag,
  name: asset.name,
  categoryId: asset.categoryId,
  category: category
    ? { _id: category._id, name: category.name, isActive: category.isActive }
    : null,
  serialNumber: asset.serialNumber ?? null,
  createdAt: asset.createdAt,
  updatedAt: asset.updatedAt,
});

const getActiveCategory = async (categoryId) => {
  const category = await AssetCategory.findById(categoryId)
    .select("name isActive")
    .lean();
  if (!category?.isActive)
    throw new AppError("Select an existing active asset category", 400);
  return category;
};

const allocateAssetTag = async () => {
  // A competing first upsert can hit the unique _id; retry once against its new counter.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const counter = await AssetTagCounter.findOneAndUpdate(
        {
          _id: "assetTag",
          value: { $gte: 0, $lt: Number.MAX_SAFE_INTEGER },
        },
        { $inc: { value: 1 } },
        {
          upsert: true,
          returnDocument: "after",
          setDefaultsOnInsert: false,
        },
      ).lean();
      if (!Number.isSafeInteger(counter?.value) || counter.value < 1) {
        throw new AppError("Asset tag counter needs reconciliation", 409);
      }
      return `AST-${String(counter.value).padStart(6, "0")}`;
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
  }
  throw new AppError("Asset tag counter needs reconciliation", 409);
};

export const createAsset = async ({ actorId, input }) => {
  await checkAccount(actorId, true);
  const data = parseAssetInput(input);
  const category = await getActiveCategory(data.categoryId);
  try {
    await Asset.init();
  } catch (error) {
    if (error.code === 11000)
      throw new AppError(
        "Asset creation is temporarily unavailable; check existing tags",
        503,
      );
    throw error;
  }
  const assetTag = await allocateAssetTag();
  try {
    const asset = await Asset.create({ ...data, assetTag });
    return toAssetResponse(asset, category);
  } catch (error) {
    // Never rewind the counter or overwrite inventory after a failed insertion.
    if (error.code === 11000)
      throw new AppError("Asset tag conflict; check the tag counter", 409);
    throw error;
  }
};

export const listAssets = async ({ actorId, query = {} }) => {
  await checkAccount(actorId, true);
  const { search, categoryId, page, limit } = parseAssetQuery(query);
  const filter = {};
  if (categoryId) filter.categoryId = categoryId;
  if (search) {
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = ["name", "assetTag", "serialNumber"].map((field) => ({
      [field]: { $regex: escaped, $options: "i" },
    }));
  }
  const [assets, total] = await Promise.all([
    Asset.find(filter)
      .select(assetFields)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Asset.countDocuments(filter),
  ]);
  // Load only page category labels, including inactive ones; retain IDs if a reference is missing.
  const categories = assets.length
    ? await AssetCategory.find({
        _id: { $in: assets.map((asset) => asset.categoryId) },
      })
        .select("name isActive")
        .lean()
    : [];
  const categoriesById = new Map(
    categories.map((category) => [String(category._id), category]),
  );
  return {
    items: assets.map((asset) =>
      toAssetResponse(asset, categoriesById.get(String(asset.categoryId))),
    ),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
};

export const updateAsset = async ({ actorId, assetId, input }) => {
  await checkAccount(actorId, true);
  if (!mongoose.isObjectIdOrHexString(assetId))
    throw new AppError("Invalid asset ID", 400);
  const changes = parseAssetUpdate(input);
  let category;
  if (changes.categoryId)
    category = await getActiveCategory(changes.categoryId);
  const asset = await Asset.findByIdAndUpdate(
    assetId,
    { $set: changes },
    {
      returnDocument: "after",
      runValidators: true,
    },
  )
    .select(assetFields)
    .lean();
  if (!asset) throw new AppError("Asset not found", 404);
  if (!category)
    category = await AssetCategory.findById(asset.categoryId)
      .select("name isActive")
      .lean();
  return toAssetResponse(asset, category);
};
