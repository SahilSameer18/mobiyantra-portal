import mongoose from 'mongoose';

const lookupFields = {
  name: { type: String, required: true, trim: true, unique: true },
  isActive: { type: Boolean, required: true, default: true },
};

const companySchema = new mongoose.Schema(lookupFields, { timestamps: true });
const departmentSchema = new mongoose.Schema({
  ...lookupFields,
  workingDays: { type: [Number], required: true, default: undefined },
}, { timestamps: true });
const designationSchema = new mongoose.Schema(lookupFields, { timestamps: true });

export const Company = mongoose.model('Company', companySchema);
export const Department = mongoose.model('Department', departmentSchema);
export const Designation = mongoose.model('Designation', designationSchema);
