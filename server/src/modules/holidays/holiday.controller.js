import { getHolidays, createHoliday, updateHoliday, deleteHoliday } from "./holiday.service.js";

export const getHolidayList = async (req, res) => {
  const holidays = await getHolidays({ actorId: req.user.id, query: req.query });
  res.json({ success: true, message: "Holidays retrieved", data: holidays });
};

export const addHoliday = async (req, res) => {
  const holiday = await createHoliday({ actorId: req.user.id, input: req.body });
  res.status(201).json({ success: true, message: "Holiday created", data: holiday });
};

export const editHoliday = async (req, res) => {
  const holiday = await updateHoliday({ actorId: req.user.id, holidayId: req.params.id, input: req.body });
  res.json({ success: true, message: "Holiday updated", data: holiday });
};

export const removeHoliday = async (req, res) => {
  const holiday = await deleteHoliday({ actorId: req.user.id, holidayId: req.params.id });
  res.json({ success: true, message: "Holiday deleted", data: holiday });
};
