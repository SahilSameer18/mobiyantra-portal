import mongoose from "mongoose";
import { AppError } from "../../utils/AppError.js";
import { openPrivateFile } from "../../utils/fileStorage.js";
import { Employee } from "../employees/employee.model.js";
import { Company } from "../organizations/organizations.model.js";
import {
  startFileUpload,
  confirmFileAttached,
  abandonFileUpload,
} from "../storage/file-operation.service.js";
import { Payslip } from "./payslip.model.js";
import {
  isPermittedPayslipPeriod,
  parsePayslipDetailQuery,
  parsePayslipFileQuery,
  parsePayslipId,
  parsePayslipListQuery,
  parsePayslipPublication,
  validatePayslipHistoryPagination,
  validatePayslipRecord,
} from "./payslip.validation.js";

// Read-only preflight, not a transaction or authorization for a future commit.
// Later mutation services must recheck actor/recipient/company inside their guard.
export async function getPayslipUploadContext({ actorId, employeeId }) {
  parsePayslipId(actorId);
  parsePayslipId(employeeId);
  const actor = await Employee.findById(actorId).select("role status").lean();
  if (!actor) throw new AppError("Account not found", 404);
  if (actor.role !== "admin" || actor.status !== "active")
    throw new AppError("Active Admin access is required", 403);
  const employee = await Employee.findById(employeeId)
    .select("role status company")
    .lean();
  if (!employee) throw new AppError("Employee not found", 404);
  if (
    employee.role !== "employee" ||
    !["active", "disabled"].includes(employee.status)
  )
    throw new AppError(
      "Payslip recipient must be an active or disabled employee",
      409,
    );
  const company = await Company.findById(employee.company)
    .select("name")
    .lean();
  if (!company)
    throw new AppError("Employee company needs reconciliation", 409);
  return {
    actorId,
    employeeId,
    companySnapshot: { companyId: company._id, name: company.name },
  };
}

// Fail closed if a query did not load the matching current version.
function currentRevision(record) {
  const revision = record.versions?.find(
    (version) => version.number === record.currentVersion,
  );
  if (!revision?.file)
    throw new AppError("Payslip version records need reconciliation", 409);
  return revision;
}
// Construct portal URLs; never return the stored provider locator or signature.
function publicFile(record, revision, retained = false) {
  const url = `/api/payslips/${record._id}/file${retained ? `?version=${revision.number}` : ""}`;
  return {
    mimeType: revision.file.mimeType,
    sizeBytes: revision.file.sizeBytes,
    uploadedAt: revision.uploadedAt,
    url,
    downloadUrl: `${url}${retained ? "&" : "?"}download=true`,
  };
}
function summary(record) {
  return {
    _id: record._id,
    year: record.year,
    month: record.month,
    company: {
      _id: record.companySnapshot.companyId,
      name: record.companySnapshot.name,
    },
    currentVersion: record.currentVersion,
    publishedAt: record.publishedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    file: publicFile(record, currentRevision(record)),
  };
}

// Mapping only: caller must first establish account/record ownership. Never pass
// req.query/req.body as options, or return a Mongoose document directly.
export function toEmployeePayslip(record) {
  if (record.status !== "published")
    throw new AppError("Payslip not found", 404);
  return summary(record);
}
// Admin lists include recipient and visibility, without the complete history.
export function toAdminPayslip(record) {
  return {
    ...summary(record),
    employeeId: record.employeeId,
    status: record.status,
    publishedBy: record.publishedBy,
    withdrawnAt: record.withdrawnAt ?? null,
    withdrawnBy: record.withdrawnBy ?? null,
  };
}
// Admin detail returns bounded version/action pages, newest first.
export function toAdminPayslipDetails(
  record,
  { historyPage = 1, historyLimit = 20 } = {},
) {
  validatePayslipHistoryPagination({ historyPage, historyLimit });
  if (!Array.isArray(record.history))
    throw new AppError("Payslip action history needs reconciliation", 409);
  const offset = (historyPage - 1) * historyLimit;
  const paginate = (values) =>
    values
      .slice()
      .reverse()
      .slice(offset, offset + historyLimit);
  const pagination = (total) => ({
    page: historyPage,
    limit: historyLimit,
    total,
    totalPages: Math.ceil(total / historyLimit),
  });
  return {
    ...toAdminPayslip(record),
    withdrawalReason: record.withdrawalReason ?? null,
    versions: paginate(record.versions).map((version) => ({
      number: version.number,
      ...publicFile(record, version, true),
      uploadedBy: version.uploadedBy,
      correctionReason: version.correctionReason ?? null,
    })),
    history: paginate(record.history).map((action) => ({
      action: action.action,
      version: action.version,
      actorId: action.actorId,
      at: action.at,
      reason: action.reason ?? null,
    })),
    versionsPagination: pagination(record.versions.length),
    historyPagination: pagination(record.history.length),
  };
}

function reportDeferred(id) {
  try {
    console.warn("Payslip file cleanup deferred", { operationId: id });
  } catch {
    /* diagnostics only */
  }
}

async function requireActiveActor(actorId, { adminOnly = false } = {}) {
  parsePayslipId(actorId);
  const actor = await Employee.findById(actorId).select("role status").lean();
  if (!actor) throw new AppError("Account not found", 404);
  if (actor.status !== "active" || !["employee", "admin"].includes(actor.role))
    throw new AppError("Active account access is required", 403);
  if (adminOnly && actor.role !== "admin")
    throw new AppError("Active Admin access is required", 403);
  return actor;
}

// POST /api/payslips: Active Admin publishes one monthly PDF for an active/disabled employee.
export async function publishPayslip(
  { actorId, input, buffer },
  { signal } = {},
) {
  parsePayslipId(actorId);
  const { employeeId, year, month } = parsePayslipPublication(input);
  await getPayslipUploadContext({ actorId, employeeId });
  const existing = await Payslip.findOne({ employeeId, year, month })
    .select("_id")
    .lean();
  if (existing) {
    throw new AppError(
      "Payslip already exists for this employee and period",
      409,
    );
  }

  const operation = await startFileUpload(
    {
      actorId,
      employeeId,
      module: "payslips",
      payslip: {
        mode: "initial",
        year,
        month,
        expectedVersion: 0,
        expectedStatus: null,
      },
      buffer,
    },
    { signal },
  );

  try {
    if (signal?.aborted) throw new AppError("File upload was cancelled", 400);
    const now = new Date();
    const saved = await mongoose.connection.transaction(async (session) => {
      const actor = await Employee.findOneAndUpdate(
        { _id: actorId, role: "admin", status: "active" },
        { $inc: { __v: 1 } },
        { session, returnDocument: "after" },
      );
      if (!actor) throw new AppError("Active Admin access is required", 403);
      const employee = await Employee.findById(employeeId)
        .select("role status company")
        .session(session)
        .lean();
      if (!employee) throw new AppError("Employee not found", 404);
      if (
        employee.role !== "employee" ||
        !["active", "disabled"].includes(employee.status)
      ) {
        throw new AppError(
          "Payslip recipient must be an active or disabled employee",
          409,
        );
      }
      // Serialize publication with employment changes. A snapshot read alone
      // would allow the old company to be saved after a concurrent transfer.
      const guardedEmployee = await Employee.findOneAndUpdate(
        {
          _id: employeeId,
          role: "employee",
          status: { $in: ["active", "disabled"] },
          company: employee.company,
        },
        { $inc: { __v: 1 } },
        { session, returnDocument: "after" },
      );
      if (!guardedEmployee)
        throw new AppError("Employee changed during Payslip publication", 409);
      const company = await Company.findById(employee.company)
        .select("name")
        .session(session)
        .lean();
      if (!company)
        throw new AppError("Employee company needs reconciliation", 409);
      if (!isPermittedPayslipPeriod(year, month, now)) {
        throw new AppError(
          "Payslips may only be published for past or current IST months",
          400,
        );
      }

      const candidate = {
        _id: operation.requestId,
        employeeId,
        year,
        month,
        companySnapshot: { companyId: company._id, name: company.name },
        status: "published",
        currentVersion: 1,
        publishedAt: now,
        publishedBy: actorId,
        withdrawnAt: null,
        withdrawnBy: null,
        withdrawalReason: null,
        versions: [
          {
            number: 1,
            file: operation.file,
            uploadedBy: actorId,
            uploadedAt: now,
            correctionReason: null,
          },
        ],
        history: [
          {
            action: "published",
            version: 1,
            actorId,
            at: now,
            reason: null,
          },
        ],
      };
      validatePayslipRecord(candidate, { now });

      let created;
      try {
        [created] = await Payslip.create([candidate], { session });
      } catch (error) {
        if (error?.code === 11000) {
          throw new AppError(
            "Payslip already exists for this employee and period",
            409,
          );
        }
        throw error;
      }
      await confirmFileAttached({ id: operation._id, actorId, session });
      return created?.toObject ? created.toObject() : candidate;
    });
    return toAdminPayslipDetails(saved);
  } catch (error) {
    try {
      await abandonFileUpload({ id: operation._id });
    } catch {
      reportDeferred(operation._id);
    }
    throw error;
  }
}

// GET /api/payslips/me: Active employee lists own published latest payslips.
export async function listMyPayslips({ actorId, query = {} }) {
  const actor = await requireActiveActor(actorId);
  if (actor.role !== "employee")
    throw new AppError("Employee payslip access is not allowed", 403);
  const { year, month, page, limit } = parsePayslipListQuery(query, {
    admin: false,
  });
  const filter = { employeeId: actorId, status: "published" };
  if (year !== undefined) filter.year = year;
  if (month !== undefined) filter.month = month;

  const [records, total] = await Promise.all([
    Payslip.find(filter)
      .select("+versions")
      .sort({ year: -1, month: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Payslip.countDocuments(filter),
  ]);
  return {
    payslips: records.map(toEmployeePayslip),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
}

// GET /api/payslips: Active Admin management list across employees/statuses.
export async function listAdminPayslips({ actorId, query = {} }) {
  await requireActiveActor(actorId, { adminOnly: true });
  const { employeeId, year, month, status, page, limit } =
    parsePayslipListQuery(query, { admin: true });
  const filter = {};
  if (employeeId !== undefined) filter.employeeId = employeeId;
  if (year !== undefined) filter.year = year;
  if (month !== undefined) filter.month = month;
  if (status !== undefined) filter.status = status;

  const [records, total] = await Promise.all([
    Payslip.find(filter)
      .select("+versions")
      .sort({ year: -1, month: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Payslip.countDocuments(filter),
  ]);
  return {
    payslips: records.map(toAdminPayslip),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
}

// GET /api/payslips/:id: Admin gets bounded history; active owner gets published metadata only.
export async function getPayslipDetails({ actorId, payslipId, query = {} }) {
  parsePayslipId(payslipId);
  const actor = await requireActiveActor(actorId);
  const isAdmin = actor.role === "admin";
  const parsedQuery = parsePayslipDetailQuery(query, { admin: isAdmin });

  if (isAdmin) {
    const record = await Payslip.findById(payslipId)
      .select("+withdrawalReason +versions +history")
      .lean();
    if (!record) throw new AppError("Payslip not found", 404);
    return toAdminPayslipDetails(record, parsedQuery);
  }

  const record = await Payslip.findOne({
    _id: payslipId,
    employeeId: actorId,
    status: "published",
  })
    .select("+versions")
    .lean();
  if (!record) throw new AppError("Payslip not found", 404);
  return toEmployeePayslip(record);
}

// GET /api/payslips/:id/file: Private PDF stream for active owner (latest published) or Admin (retained versions).
export async function readPayslipFile(
  { actorId, payslipId, query = {} },
  { signal } = {},
) {
  parsePayslipId(payslipId);
  const actor = await requireActiveActor(actorId);
  const isAdmin = actor.role === "admin";
  const { version, download } = parsePayslipFileQuery(query, {
    admin: isAdmin,
  });

  const record = await Payslip.findOne(
    isAdmin
      ? { _id: payslipId }
      : { _id: payslipId, employeeId: actorId, status: "published" },
  )
    .select("year month status currentVersion +versions")
    .lean();
  if (!record) throw new AppError("Payslip not found", 404);

  const targetVersion = isAdmin ? (version ?? record.currentVersion) : record.currentVersion;
  const revision = record.versions?.find(
    (entry) => entry.number === targetVersion,
  );
  if (!revision?.file) {
    if (isAdmin && version !== undefined) {
      throw new AppError("Payslip version not found", 404);
    }
    throw new AppError("Payslip version records need reconciliation", 409);
  }

  const file = await openPrivateFile(revision.file, { signal });
  return {
    ...file,
    download,
    year: record.year,
    month: record.month,
    version: revision.number,
  };
}
