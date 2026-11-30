import mongoose from "mongoose";
import { isDateOnly } from "../../utils/dates.js";

const holidaySchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 200 },
  date: {
    type: String,
    required: true,
    validate: { validator: isDateOnly, message: "Enter a valid holiday date (YYYY-MM-DD)" },
  },
  category: { type: String, trim: true, maxlength: 100, default: null },
  // A listed festival is not automatically a day off; Admin must specify this.
  officeClosed: { type: Boolean, required: true },
}, { timestamps: true });

// Dates are not unique: different holidays can fall on the same date.
holidaySchema.index({ date: 1, _id: 1 });

export const Holiday = mongoose.model("Holiday", holidaySchema);
