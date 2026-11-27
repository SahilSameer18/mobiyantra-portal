import { createLeaveRequest, getLeaveBalance } from "./leave.service.js";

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
  const leave = await createLeaveRequest({ employeeId: req.user.id, input: req.body });
  res.status(201).json({
    success: true,
    message: "Leave request submitted",
    data: leave,
  });
};
