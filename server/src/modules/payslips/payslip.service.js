import { AppError } from "../../utils/AppError.js";
import { Employee } from "../employees/employee.model.js";
import { Company } from "../organizations/organizations.model.js";
import { parsePayslipId, validatePayslipHistoryPagination } from "./payslip.validation.js";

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
