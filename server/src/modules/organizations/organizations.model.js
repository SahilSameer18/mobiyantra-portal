import mongoose from 'mongoose';

const isoWeekday = (day) => Number.isInteger(day) && day >= 1 && day <= 7;

const lookupFields = {
  name: { type: String, required: true, trim: true, unique: true },
  isActive: { type: Boolean, required: true, default: true },
  registrationRevision: { type: mongoose.Schema.Types.ObjectId, select: false },
  pendingRegistrations: { type: Number, select: false },
};

const companySchema = new mongoose.Schema(lookupFields, { timestamps: true });
const departmentSchema = new mongoose.Schema({
  ...lookupFields,
  workingDays: {
    type: [Number],
    required: true,
    default: undefined,
    validate: {
      validator: (days) => days.length > 0 && days.every(isoWeekday) && new Set(days).size === days.length,
      message: 'Use distinct ISO weekdays from 1 to 7',
    },
  },
}, { timestamps: true });
const designationSchema = new mongoose.Schema(lookupFields, { timestamps: true });

export const Company = mongoose.model('Company', companySchema);
export const Department = mongoose.model('Department', departmentSchema);
export const Designation = mongoose.model('Designation', designationSchema);

export const OrganizationSeed = mongoose.model('OrganizationSeed', new mongoose.Schema({ _id: String }));
