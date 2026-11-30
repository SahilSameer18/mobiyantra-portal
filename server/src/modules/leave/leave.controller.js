import {
  createLeaveRequest,
  getLeaveBalance,
  getMyLeaveRequests,
  getMyLeaveRequest,
  cancelMyLeaveRequest,
  getMyMonthlyUsage,
} from "./leave.service.js";

export const getMyLeaveBalance = async (req, res) => {
  // Use the authenticated account, never an employee ID supplied by the client.
  const balance = await getLeaveBalance({ employeeId: req.user.id });
  res.json({
    success: true,
    message: "Leave balance retrieved",
    data: balance,
  });
};

export const applyLeave = async (req, res) => {
  const leave = await createLeaveRequest({
    employeeId: req.user.id,
    input: req.body,
  });
  res.status(201).json({
    success: true,
    message: "Leave request submitted",
    data: leave,
  });
};

export const getMyRequests = async (req, res) => {
  const result = await getMyLeaveRequests({
    employeeId: req.user.id,
    query: req.query,
  });
  res.json({
    success: true,
    message: "Leave requests retrieved",
    data: result.items,
    counts: result.counts,
    pagination: result.pagination,
  });
};

export const getMyRequestDetails = async (req, res) => {
  const leave = await getMyLeaveRequest({
    employeeId: req.user.id,
    requestId: req.params.id,
  });
  res.json({
    success: true,
    message: "Leave request retrieved",
    data: leave,
  });
};

export const cancelMyRequest = async (req, res) => {
  const leave = await cancelMyLeaveRequest({ employeeId: req.user.id, requestId: req.params.id });
  res.json({ success: true, message: "Leave request cancelled", data: leave });
};

export const getMonthlyUsage = async (req, res) => {
  const usage = await getMyMonthlyUsage({ employeeId: req.user.id, query: req.query });
  res.json({ success: true, message: "Monthly leave usage retrieved", data: usage });
};
