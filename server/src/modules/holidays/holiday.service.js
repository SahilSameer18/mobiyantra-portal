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

const ensureHolidayIndexes = async () => {
  try {
    // Wait for uniqueness before writing, including the first request after startup.
    await Holiday.init();
  } catch (error) {
    if (error.code !== 11000) throw error;
    // init() caches a failed index build. Retry explicitly so cleanup can recover
    // on the next request without requiring the running server to restart.
    try {
      await Holiday.createIndexes();
    } catch (indexError) {
      if (indexError.code === 11000) {
        throw new AppError("Holiday changes are temporarily unavailable. Please contact your administrator.", 503);
      }
      throw indexError;
    }
  }
};

// Internal calendar source. Callers enforce their own operation's permissions.
// Return both closures and ordinary listings; consumers check officeClosed explicitly.
export const listHolidays = async (query = {}, { session, maxRows } = {}) => {
  const { from, to } = parseHolidayQuery(query);
  const filter = {};
  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = from;
    if (to) filter.date.$lte = to;
  }
  const holidaysQuery = Holiday.find(filter)
    .select("name date category officeClosed")
    .sort({ date: 1, _id: 1 });
  if (session) holidaysQuery.session(session);
  if (maxRows) holidaysQuery.limit(maxRows + 1);
  const holidays = await holidaysQuery.lean();
  if (maxRows && holidays.length > maxRows) {
    throw new AppError('Too many Calendar holidays; select a shorter period', 413);
  }
  return holidays.map(toHolidayResponse);
};

export const getHolidays = async ({ actorId, query = {} }) => {
  await checkAccount(actorId);
  return listHolidays(query);
};

export const createHoliday = async ({ actorId, input }) => {
  await checkAccount(actorId, true);
  const data = parseHolidayInput(input);
  await ensureHolidayIndexes();
  try {
    const holiday = await Holiday.create(data);
    return toHolidayResponse(holiday);
  } catch (error) {
    if (error.code === 11000) throw new AppError("A holiday with this name already exists on this date", 409);
    throw error;
  }
};

export const updateHoliday = async ({ actorId, holidayId, input }) => {
  await checkAccount(actorId, true);
  if (!mongoose.isObjectIdOrHexString(holidayId)) throw new AppError("Invalid holiday ID", 400);
  const changes = parseHolidayUpdate(input);
  await ensureHolidayIndexes();
  // Patch only supplied fields; an omitted category must not erase the saved value.
  try {
    const holiday = await Holiday.findByIdAndUpdate(
      holidayId, { $set: changes }, { returnDocument: "after", runValidators: true },
    ).select("name date category officeClosed").lean();
    if (!holiday) throw new AppError("Holiday not found", 404);
    return toHolidayResponse(holiday);
  } catch (error) {
    if (error.code === 11000) throw new AppError("A holiday with this name already exists on this date", 409);
    throw error;
  }
};

export const deleteHoliday = async ({ actorId, holidayId }) => {
  await checkAccount(actorId, true);
  if (!mongoose.isObjectIdOrHexString(holidayId)) throw new AppError("Invalid holiday ID", 400);
  // Delete this record only. Other occasions on the same date remain intact.
  const holiday = await Holiday.findByIdAndDelete(holidayId).select("_id").lean();
  if (!holiday) throw new AppError("Holiday not found", 404);
  return { _id: holiday._id };
};
