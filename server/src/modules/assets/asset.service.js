import mongoose from "mongoose";
import { Employee } from "../employees/employee.model.js";
import { AssetCategory } from "./asset-category.model.js";
import { parseCategoryInput, parseCategoryUpdate, parseCategoryQuery } from "./asset.validation.js";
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
