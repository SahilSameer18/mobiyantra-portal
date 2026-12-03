import { Router } from "express";
import { requireAdmin } from "../../middlewares/authenticate.js";
import { getHolidayList, addHoliday, editHoliday, removeHoliday } from "./holiday.controller.js";

export const holidayRouter = Router();

// app.js authenticates before this router; services check stored account permissions.
// GET /api/holidays: active employees and Admins can view the shared holiday list.
holidayRouter.get("/", getHolidayList);

// POST /api/holidays: only an active Admin can add a holiday and its closure flag.
holidayRouter.post("/", requireAdmin, addHoliday);

// PATCH /api/holidays/:id: only an active Admin can edit the supplied holiday fields.
holidayRouter.patch("/:id", requireAdmin, editHoliday);

// DELETE /api/holidays/:id: only an active Admin can delete this holiday record.
holidayRouter.delete("/:id", requireAdmin, removeHoliday);
