import mongoose from "mongoose";
import { Employee } from "../employees/employee.model.js";
import { AssetCategory } from "./asset-category.model.js";
import { Asset } from "./asset.model.js";
import { AssetTagCounter } from "./asset-tag-counter.model.js";
import { AssetAssignment } from "./asset-assignment.model.js";
import { AssetRequest } from "./asset-request.model.js";
import {
  parseCategoryInput,
  parseCategoryUpdate,
  parseCategoryQuery,
  parseAssetInput,
  parseAssetUpdate,
  parseAssetQuery,
  parseAssignmentInput,
  parseOwnAssetQuery,
  parseAssetRequestInput,
  parseAssetRequestQuery,
  parseAssetRequestDecision,
  parseAssetRequestCancellation,
  parseAssetRequestCompletion,
  parseAssignedAssetRequestInput,
  parseAssetRecovery,
} from "./asset.validation.js";
import { AppError } from "../../utils/AppError.js";
import { serializeRequestPhotos } from './asset-photo.service.js';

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

const assetFields = "assetTag name categoryId serialNumber currentAssignmentId createdAt updatedAt";
const toAssetResponse = (asset, category, assignment = null) => ({
  _id: asset._id,
  assetTag: asset.assetTag,
  name: asset.name,
  categoryId: asset.categoryId,
  category: category
    ? { _id: category._id, name: category.name, isActive: category.isActive }
    : null,
  serialNumber: asset.serialNumber ?? null,
  currentAssignmentId: asset.currentAssignmentId ?? null,
  assignmentStatus: asset.currentAssignmentId ? "assigned" : "available",
  assignment,
  createdAt: asset.createdAt,
  updatedAt: asset.updatedAt,
});

const loadCurrentAssignments = async (assets) => {
  const assigned = assets.filter(asset => asset.currentAssignmentId);
  if (!assigned.length) return new Map();
  const assignments = await AssetAssignment.find({
    _id: { $in: assigned.map(asset => asset.currentAssignmentId) }, returnedAt: null,
  }).select("assetId employeeId assignedBy assignedAt").lean();
  const byId = new Map(assignments.map(assignment => [String(assignment._id), assignment]));
  for (const asset of assigned) {
    const assignment = byId.get(String(asset.currentAssignmentId));
    if (!assignment || String(assignment.assetId) !== String(asset._id)) {
      throw new AppError("Asset assignment records need reconciliation", 409);
    }
  }
  const employees = await Employee.find({
    _id: { $in: assignments.map(assignment => assignment.employeeId) },
  }).select("fullName").lean();
  const employeesById = new Map(employees.map(employee => [String(employee._id), employee]));
  return new Map(assignments.map(assignment => {
    const employee = employeesById.get(String(assignment.employeeId));
    return [String(assignment._id), {
      _id: assignment._id, assignedAt: assignment.assignedAt, assignedBy: assignment.assignedBy,
      employee: { _id: assignment.employeeId, fullName: employee?.fullName ?? null },
    }];
  }));
};

const getActiveCategory = async (categoryId, session) => {
  const query = AssetCategory.findById(categoryId).select("name isActive");
  if (session) query.session(session);
  const category = await query.lean();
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
  const { search, categoryId, page, limit, assignmentStatus, employeeId } = parseAssetQuery(query);
  const filter = {};
  if (categoryId) filter.categoryId = categoryId;
  // Equality to null includes older Phase 2 records where the field is absent.
  if (assignmentStatus === "available") filter.currentAssignmentId = null;
  if (assignmentStatus === "assigned") filter.currentAssignmentId = { $ne: null };
  if (employeeId) {
    const assignments = await AssetAssignment.find({ employeeId, returnedAt: null }).select("_id").lean();
    filter.currentAssignmentId = { $in: assignments.map(assignment => assignment._id) };
  }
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
  const assignments = await loadCurrentAssignments(assets);
  return {
    items: assets.map((asset) =>
      toAssetResponse(asset, categoriesById.get(String(asset.categoryId)),
        assignments.get(String(asset.currentAssignmentId))),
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
  const assignments = await loadCurrentAssignments([asset]);
  return toAssetResponse(asset, category, assignments.get(String(asset.currentAssignmentId)));
};

const ensureAssignmentIndexes = async () => {
  try {
    await Promise.all([Asset.init(), AssetAssignment.init()]);
  } catch (error) {
    if (error.code === 11000) throw new AppError("Asset assignment indexes need reconciliation", 503);
    throw error;
  }
};

const guardEmployee = async (employeeId, session) => {
  // A real employee write serializes issuance with account changes and other guarded work.
  const employee = await Employee.findOneAndUpdate(
    { _id: employeeId }, { $inc: { __v: 1 } }, { returnDocument: "after", session },
  ).select("fullName role status").lean();
  if (!employee) throw new AppError("Employee not found", 404);
  if (employee.role !== "employee" || employee.status !== "active") {
    throw new AppError("Equipment can only be assigned to an active employee", 403);
  }
  return employee;
};

// Both direct issue and fulfillment use the caller's transaction, never a nested commit.
const issueAsset = async ({ actorId, employeeId, assetId, expectedCategoryId, session }) => {
  const employee = await guardEmployee(employeeId, session);
  const assignmentId = new mongoose.Types.ObjectId();
  // Later issuance/return workflows must use this same conditional asset guard.
  const filter = { _id: assetId, currentAssignmentId: null };
  if (expectedCategoryId) filter.categoryId = expectedCategoryId;
  const asset = await Asset.findOneAndUpdate(
    filter,
    { $set: { currentAssignmentId: assignmentId } },
    { returnDocument: "after", runValidators: true, session },
  ).select(assetFields).lean();
  if (!asset) {
    if (!await Asset.exists({ _id: assetId }).session(session)) throw new AppError("Asset not found", 404);
    throw new AppError(expectedCategoryId
      ? "Asset is assigned or does not match the requested category"
      : "Asset is already assigned", 409);
  }
  const [assignment] = await AssetAssignment.create([{
    _id: assignmentId, assetId: asset._id, employeeId: employee._id,
    assignedBy: actorId, assignedAt: new Date(),
  }], { session });
  const category = await AssetCategory.findById(asset.categoryId).select("name isActive").session(session).lean();
  return toAssetResponse(asset, category, {
    _id: assignment._id, assignedAt: assignment.assignedAt, assignedBy: assignment.assignedBy,
    employee: { _id: employee._id, fullName: employee.fullName },
  });
};

export const assignAsset = async ({ actorId, assetId, input }) => {
  await checkAccount(actorId, true);
  if (!mongoose.isObjectIdOrHexString(assetId)) throw new AppError("Invalid asset ID", 400);
  const { employeeId } = parseAssignmentInput(input);
  await ensureAssignmentIndexes();
  try {
    return await mongoose.connection.transaction(session => issueAsset({ actorId, employeeId, assetId, session }));
  } catch (error) {
    if (error.code === 11000) throw new AppError("Asset already has an open assignment", 409);
    throw error;
  }
};

export const listOwnAssets = async ({ actorId, query = {} }) => {
  const actor = await checkAccount(actorId);
  if (actor.role !== "employee") throw new AppError("Employee access required", 403);
  const { page, limit } = parseOwnAssetQuery(query);
  const filter = { employeeId: actorId, returnedAt: null };
  const [assignments, total] = await Promise.all([
    AssetAssignment.find(filter).select("assetId assignedAt").sort({ assignedAt: -1, _id: -1 })
      .skip((page - 1) * limit).limit(limit).lean(),
    AssetAssignment.countDocuments(filter),
  ]);
  const assets = assignments.length ? await Asset.find({
    _id: { $in: assignments.map(assignment => assignment.assetId) },
    currentAssignmentId: { $in: assignments.map(assignment => assignment._id) },
  }).select(assetFields).lean() : [];
  const byId = new Map(assets.map(asset => [String(asset._id), asset]));
  const categories = assets.length ? await AssetCategory.find({
    _id: { $in: assets.map(asset => asset.categoryId) },
  }).select("name isActive").lean() : [];
  const categoriesById = new Map(categories.map(category => [String(category._id), category]));
  const items = assignments.map(assignment => {
    const asset = byId.get(String(assignment.assetId));
    if (!asset || String(asset.currentAssignmentId) !== String(assignment._id)) {
      throw new AppError("Asset assignment records need reconciliation", 409);
    }
    return toAssetResponse(asset, categoriesById.get(String(asset.categoryId)), {
      _id: assignment._id, assignedAt: assignment.assignedAt,
    });
  });
  return { items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
};

const checkEmployeeAccount = async actorId => {
  const actor = await checkAccount(actorId);
  if (actor.role !== "employee") throw new AppError("Employee access required", 403);
};

const supportedRequestTypes = ["new", "repair", "return"];

const ensureRequestIndexes = async () => {
  try {
    await AssetRequest.init();
  } catch (error) {
    if (error.code === 11000) throw new AppError("Equipment request indexes need reconciliation", 503);
    throw error;
  }
};

const requestFields = "employeeId type categoryId description status decidedBy decidedAt remark cancelledAt recovery assetId assignmentId completedBy completedAt createdAt updatedAt +photos";
const toRequestResponse = (request, category) => ({
  _id: request._id,
  employeeId: request.employeeId,
  type: request.type,
  categoryId: request.categoryId,
  category: category ? { _id: category._id, name: category.name, isActive: category.isActive } : null,
  description: request.description,
  photos: serializeRequestPhotos(request.photos, request._id),
  status: request.status,
  decidedBy: request.decidedBy ?? null,
  decidedAt: request.decidedAt ?? null,
  remark: request.remark ?? null,
  cancelledAt: request.cancelledAt ?? null,
  ...(request.recovery ? { recovery: {
    receivedBy: request.recovery.receivedBy,
    receivedAt: request.recovery.receivedAt,
    reason: request.recovery.reason,
  } } : {}),
  assetId: request.assetId ?? null,
  assignmentId: request.assignmentId ?? null,
  completedBy: request.completedBy ?? null,
  completedAt: request.completedAt ?? null,
  createdAt: request.createdAt,
  updatedAt: request.updatedAt,
});

export const createAssetRequest = async ({ actorId, input }) => {
  await checkEmployeeAccount(actorId);
  const data = parseAssetRequestInput(input);
  await ensureRequestIndexes();
  try {
    return await mongoose.connection.transaction(async session => {
      // Coordinate stored eligibility with the request write; the unique index prevents duplicates.
      const employee = await Employee.findOneAndUpdate(
        { _id: actorId }, { $inc: { __v: 1 } }, { returnDocument: "after", session },
      ).select("role status").lean();
      if (!employee) throw new AppError("Account not found", 404);
      if (employee.role !== "employee" || employee.status !== "active") {
        throw new AppError("Employee access required", 403);
      }
      const category = await getActiveCategory(data.categoryId, session);
      const [request] = await AssetRequest.create([{
        ...data, employeeId: actorId, type: "new", status: "pending",
      }], { session });
      return toRequestResponse(request, category);
    });
  } catch (error) {
    if (error.code === 11000) throw new AppError("An open equipment request already exists for this category", 409);
    throw error;
  }
};

const listRequests = async (filters, ownEmployeeId) => {
  const { type, status, categoryId, employeeId, page, limit } = filters;
  const filter = { type: type ?? { $in: supportedRequestTypes } };
  if (status) filter.status = status;
  if (categoryId) filter.categoryId = categoryId;
  if (ownEmployeeId || employeeId) filter.employeeId = ownEmployeeId ?? employeeId;
  const [requests, total] = await Promise.all([
    AssetRequest.find(filter).select(requestFields).sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit).limit(limit).lean(),
    AssetRequest.countDocuments(filter),
  ]);
  const categories = requests.length ? await AssetCategory.find({
    _id: { $in: requests.map(request => request.categoryId) },
  }).select("name isActive").lean() : [];
  const categoriesById = new Map(categories.map(category => [String(category._id), category]));
  const employees = !ownEmployeeId && requests.length ? await Employee.find({
    _id: { $in: requests.map(request => request.employeeId) },
  }).select("fullName").lean() : [];
  const employeesById = new Map(employees.map(employee => [String(employee._id), employee]));
  const items = requests.map(request => {
    const item = toRequestResponse(request, categoriesById.get(String(request.categoryId)));
    if (!ownEmployeeId) {
      item.employee = { _id: request.employeeId, fullName: employeesById.get(String(request.employeeId))?.fullName ?? null };
    }
    return item;
  });
  return { items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
};

export const listOwnAssetRequests = async ({ actorId, query = {} }) => {
  await checkEmployeeAccount(actorId);
  return listRequests(parseAssetRequestQuery(query), actorId);
};

export const listAssetRequests = async ({ actorId, query = {} }) => {
  await checkAccount(actorId, true);
  return listRequests(parseAssetRequestQuery(query, true));
};

const requestWithCategory = async (request, session) => {
  const query = AssetCategory.findById(request.categoryId).select("name isActive");
  if (session) query.session(session);
  const category = await query.lean();
  return toRequestResponse(request, category);
};

const getPendingRequestCategory = async filter => {
  const pending = await AssetRequest.findOne({ ...filter, status: "pending" }).select("categoryId").lean();
  if (!pending) {
    if (!await AssetRequest.exists(filter)) throw new AppError("Equipment request not found", 404);
    throw new AppError("Only Pending requests can be changed", 409);
  }
  // Read response labels before saving: a failed lookup must not leave a saved decision/cancellation.
  return AssetCategory.findById(pending.categoryId).select("name isActive").lean();
};

export const cancelAssetRequest = async ({ actorId, requestId, input }) => {
  await checkEmployeeAccount(actorId);
  if (!mongoose.isObjectIdOrHexString(requestId)) throw new AppError("Invalid request ID", 400);
  parseAssetRequestCancellation(input);
  const ownerFilter = { _id: requestId, employeeId: actorId, type: { $in: supportedRequestTypes } };
  const category = await getPendingRequestCategory(ownerFilter);
  // Cancellation and Admin decisions compete on the same Pending state.
  const request = await AssetRequest.findOneAndUpdate(
    { ...ownerFilter, status: "pending" }, { $set: { status: "cancelled", cancelledAt: new Date() } },
    { returnDocument: "after", runValidators: true },
  ).select(requestFields).lean();
  if (!request) {
    if (!await AssetRequest.exists(ownerFilter)) throw new AppError("Equipment request not found", 404);
    throw new AppError("Only Pending requests can be cancelled", 409);
  }
  return toRequestResponse(request, category);
};

export const decideAssetRequest = async ({ actorId, requestId, input }) => {
  await checkAccount(actorId, true);
  if (!mongoose.isObjectIdOrHexString(requestId)) throw new AppError("Invalid request ID", 400);
  const { decision, remark } = parseAssetRequestDecision(input);
  const filter = { _id: requestId, type: { $in: supportedRequestTypes } };
  const category = await getPendingRequestCategory(filter);
  const request = await AssetRequest.findOneAndUpdate(
    { ...filter, status: "pending" },
    { $set: { status: decision, remark: remark ?? null, decidedBy: actorId, decidedAt: new Date() } },
    { returnDocument: "after", runValidators: true },
  ).select(requestFields).lean();
  if (!request) {
    if (!await AssetRequest.exists(filter)) throw new AppError("Equipment request not found", 404);
    throw new AppError("Only Pending requests can be decided", 409);
  }
  // Approval is not issuance: leave inventory and assignments untouched until fulfillment.
  return toRequestResponse(request, category);
};

export const completeAssetRequest = async ({ actorId, requestId, input }) => {
  await checkAccount(actorId, true);
  if (!mongoose.isObjectIdOrHexString(requestId)) throw new AppError("Invalid request ID", 400);
  await ensureAssignmentIndexes();
  await ensureRequestIndexes();
  try {
    return await mongoose.connection.transaction(async session => {
      const request = await AssetRequest.findById(requestId).select(requestFields).session(session).lean();
      if (!request) throw new AppError("Equipment request not found", 404);
      if (!supportedRequestTypes.includes(request.type) || request.status !== "approved") {
        throw new AppError("Only Approved supported equipment requests can be completed", 409);
      }
      const data = parseAssetRequestCompletion(input, request.type);
      let completion;
      if (request.type === "new") {
        const issued = await issueAsset({
          actorId, assetId: data.assetId, employeeId: request.employeeId, expectedCategoryId: request.categoryId, session,
        });
        completion = { assetId: issued._id, assignmentId: issued.currentAssignmentId, completedAt: issued.assignment.assignedAt };
      } else {
        if (!mongoose.isObjectIdOrHexString(request.assetId) || !mongoose.isObjectIdOrHexString(request.assignmentId)) {
          throw new AppError("Equipment request is missing its captured assignment", 409);
        }
        await guardEmployee(request.employeeId, session);
        await guardCurrentAssignment({ assetId: request.assetId, employeeId: request.employeeId,
          assignmentId: request.assignmentId, session });
        completion = { completedAt: new Date() };
        if (request.type === "return") {
          const closed = await AssetAssignment.findOneAndUpdate(
            { _id: request.assignmentId, assetId: request.assetId, employeeId: request.employeeId, returnedAt: null },
            { $set: { returnedBy: actorId, returnedAt: completion.completedAt } },
            { returnDocument: "after", runValidators: true, session },
          ).select("_id").lean();
          if (!closed) throw new AppError("The captured assignment is no longer open", 409);
          const released = await Asset.findOneAndUpdate(
            { _id: request.assetId, currentAssignmentId: request.assignmentId },
            { $set: { currentAssignmentId: null } },
            { returnDocument: "after", runValidators: true, session },
          ).select("_id").lean();
          if (!released) throw new AppError("The captured assignment is no longer current", 409);
        }
      }
      // Issuance, repair guards or physical receipt must commit with request completion.
      const completed = await AssetRequest.findOneAndUpdate(
        { _id: requestId, type: request.type, status: "approved" },
        { $set: { status: "completed", ...completion, completedBy: actorId } },
        { returnDocument: "after", runValidators: true, session },
      ).select(requestFields).lean();
      if (!completed) throw new AppError("Equipment request is no longer Approved", 409);
      return requestWithCategory(completed, session);
    });
  } catch (error) {
    if (error.code === 11000) throw new AppError("Asset already has an open assignment", 409);
    throw error;
  }
};

// Admin receipt may close an active or disabled holder's exact assignment.
// Keep employee -> asset lock ordering shared with normal issue/return workflows.
export const recoverAsset = async ({ actorId, assetId, input }) => {
  await checkAccount(actorId, true);
  if (!mongoose.isObjectIdOrHexString(assetId)) throw new AppError("Invalid asset ID", 400);
  const { assignmentId, reason } = parseAssetRecovery(input);
  await ensureAssignmentIndexes();
  await ensureRequestIndexes();
  return mongoose.connection.transaction(async session => {
    const actor = await Employee.findOneAndUpdate(
      { _id: actorId, role: "admin", status: "active" }, { $inc: { __v: 1 } },
      { session, returnDocument: "after" },
    ).select("_id").lean();
    if (!actor) throw new AppError("Active Admin access is required", 403);
    const asset = await Asset.findById(assetId).select(assetFields).session(session).lean();
    if (!asset) throw new AppError("Asset not found", 404);
    if (String(asset.currentAssignmentId) !== assignmentId.toLowerCase()) {
      throw new AppError("Assignment changed or equipment was already received", 409);
    }
    const assignment = await AssetAssignment.findById(assignmentId)
      .select("assetId employeeId returnedAt").session(session).lean();
    if (!assignment || String(assignment.assetId) !== String(asset._id) || assignment.returnedAt != null) {
      throw new AppError("Asset assignment records need reconciliation", 409);
    }
    const holder = await Employee.findOneAndUpdate(
      { _id: assignment.employeeId }, { $inc: { __v: 1 } }, { session, returnDocument: "after" },
    ).select("role status").lean();
    if (!holder || holder.role !== "employee" || !["active", "disabled"].includes(holder.status)) {
      throw new AppError("Equipment holder records need reconciliation", 409);
    }
    const now = new Date();
    const released = await Asset.findOneAndUpdate(
      { _id: assetId, currentAssignmentId: assignmentId }, { $set: { currentAssignmentId: null } },
      { session, returnDocument: "after", runValidators: true },
    ).select(assetFields).lean();
    if (!released) throw new AppError("Assignment changed during receipt", 409);
    const closed = await AssetAssignment.findOneAndUpdate(
      { _id: assignmentId, assetId, employeeId: assignment.employeeId, returnedAt: null },
      { $set: { returnedAt: now, returnedBy: actorId, returnMethod: "admin_recovery", returnReason: reason } },
      { session, returnDocument: "after", runValidators: true },
    ).select("_id").lean();
    if (!closed) throw new AppError("Assignment changed during receipt", 409);
    const requests = await AssetRequest.find({
      assetId, assignmentId, type: { $in: ["repair", "return"] }, status: { $in: ["pending", "approved"] },
    }).select(requestFields).limit(2).session(session).lean();
    if (requests.length > 1 || requests.some(row => String(row.employeeId) !== String(assignment.employeeId))) {
      throw new AppError("Open equipment requests need reconciliation", 409);
    }
    let affected = null;
    if (requests.length) {
      const request = requests[0];
      // Recovery is the explicit exception: no fabricated earlier approval,
      // and no loss of the original decision/remark on an Approved request.
      affected = await AssetRequest.findOneAndUpdate({
        _id: request._id, assetId, assignmentId, employeeId: assignment.employeeId, status: request.status,
      }, { $set: {
        recovery: { receivedBy: actorId, receivedAt: now, reason },
        ...(request.type === "return"
          ? { status: "completed", completedBy: actorId, completedAt: now }
          : { status: "cancelled", cancelledAt: now }),
      } }, { session, returnDocument: "after", runValidators: true }).select(requestFields).lean();
      if (!affected) throw new AppError("Equipment request changed during receipt", 409);
    }
    const category = await AssetCategory.findById(asset.categoryId).select("name isActive").session(session).lean();
    return {
      asset: toAssetResponse(released, category),
      receipt: { assignmentId: closed._id, employeeId: assignment.employeeId,
        returnedBy: actorId, returnedAt: now, method: "admin_recovery", reason },
      request: affected ? toRequestResponse(affected, category) : null,
    };
  });
};

const guardCurrentAssignment = async ({ assetId, employeeId, assignmentId, session }) => {
  const submitting = assignmentId === undefined;
  // A real write serializes submission/completion with later receipt and reassignment.
  const asset = await Asset.findOneAndUpdate(
    { _id: assetId, currentAssignmentId: submitting ? { $ne: null } : assignmentId },
    { $inc: { __v: 1 } }, { returnDocument: "after", session },
  ).select(assetFields).lean();
  if (!asset) throw new AppError(submitting ? "Equipment not found" : "The captured assignment is no longer current", submitting ? 404 : 409);
  const assignment = await AssetAssignment.findById(asset.currentAssignmentId)
    .select("assetId employeeId returnedAt").session(session).lean();
  if (!assignment) throw new AppError("Asset assignment records need reconciliation", 409);
  if (String(assignment.employeeId) !== String(employeeId)) {
    throw new AppError(submitting ? "Equipment not found" : "The captured assignment belongs to another employee", submitting ? 404 : 409);
  }
  if (String(assignment.assetId) !== String(asset._id) || assignment.returnedAt != null) {
    throw new AppError("The captured assignment is not open for this asset", 409);
  }
  return asset;
};

export const createAssignedAssetRequest = async ({ actorId, assetId, input }) => {
  await checkEmployeeAccount(actorId);
  if (!mongoose.isObjectIdOrHexString(assetId)) throw new AppError("Invalid asset ID", 400);
  const data = parseAssignedAssetRequestInput(input);
  await ensureAssignmentIndexes();
  await ensureRequestIndexes();
  try {
    return await mongoose.connection.transaction(async session => {
      await guardEmployee(actorId, session);
      const asset = await guardCurrentAssignment({ assetId, employeeId: actorId, session });
      const [request] = await AssetRequest.create([{
        ...data, employeeId: actorId, assetId: asset._id, assignmentId: asset.currentAssignmentId,
        categoryId: asset.categoryId, status: "pending",
      }], { session });
      return requestWithCategory(request, session);
    });
  } catch (error) {
    if (error.code === 11000) throw new AppError("An open repair or return request already exists for this asset", 409);
    throw error;
  }
};
