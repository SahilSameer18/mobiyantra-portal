import mongoose from "mongoose";
import { Employee } from "../employees/employee.model.js";
import { Holiday } from "./holiday.model.js";
import { parseHolidayInput, parseHolidayQuery, parseHolidayUpdate } from "./holiday.validation.js";
import { AppError } from "../../utils/AppError.js";

const checkAccount = async (actorId, adminOnly = false) => {
  if (!mongoose.isObjectIdOrHexString(actorId)) throw new AppError("Invalid account ID", 400);
  const actor = await Employee.findById(actorId).select("role status");
  if (!actor) throw new AppError("Account not found", 404);
  if (actor.status !== "active" || !["employee", "admin"].includes(actor.role)
      || (adminOnly && actor.role !== "admin")) {
    throw new AppError("Holiday access is not allowed", 403);
  }
};

const toHolidayResponse = (holiday) => ({
  _id: holiday._id,
  name: holiday.name,
  date: holiday.date,
  category: holiday.category ?? null,
  officeClosed: holiday.officeClosed,
});

// Internal calendar source. Callers enforce their own operation's permissions.
// Return both closures and ordinary listings; consumers check officeClosed explicitly.
export const listHolidays = async (query = {}) => {
  const { from, to } = parseHolidayQuery(query);
  const filter = {};
  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = from;
    if (to) filter.date.$lte = to;
  }
  const holidays = await Holiday.find(filter)
    .select("name date category officeClosed")
    .sort({ date: 1, _id: 1 })
    .lean();
  return holidays.map(toHolidayResponse);
};

export const getHolidays = async ({ actorId, query = {} }) => {
  await checkAccount(actorId);
  return listHolidays(query);
};

export const createHoliday = async ({ actorId, input }) => {
  await checkAccount(actorId, true);
  const data = parseHolidayInput(input);
  const holiday = await Holiday.create(data);
  return toHolidayResponse(holiday);
};

export const updateHoliday = async ({ actorId, holidayId, input }) => {
  await checkAccount(actorId, true);
  if (!mongoose.isObjectIdOrHexString(holidayId)) throw new AppError("Invalid holiday ID", 400);
  const changes = parseHolidayUpdate(input);
  // Patch only supplied fields; an omitted category must not erase the saved value.
  const holiday = await Holiday.findByIdAndUpdate(
    holidayId, { $set: changes }, { returnDocument: "after", runValidators: true },
  ).select("name date category officeClosed").lean();
  if (!holiday) throw new AppError("Holiday not found", 404);
  return toHolidayResponse(holiday);
};

export const deleteHoliday = async ({ actorId, holidayId }) => {
  await checkAccount(actorId, true);
  if (!mongoose.isObjectIdOrHexString(holidayId)) throw new AppError("Invalid holiday ID", 400);
  // Delete this record only. Other occasions on the same date remain intact.
  const holiday = await Holiday.findByIdAndDelete(holidayId).select("_id").lean();
  if (!holiday) throw new AppError("Holiday not found", 404);
  return { _id: holiday._id };
};
