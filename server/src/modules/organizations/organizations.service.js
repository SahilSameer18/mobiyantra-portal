import { Types } from 'mongoose';
import { AppError } from '../../utils/AppError.js';
import { Employee } from '../employees/employee.model.js';
import { Company, Department, Designation, OrganizationSeed } from './organizations.model.js';

export const organizationModels = { company: Company, department: Department, designation: Designation };

const companyNames = [
  'Wazirz Sm India Private Limited',
  'Mobiyantra Private Limited',
  'Riddlepay Private Limited',
  'Finastraa Technologies Private Limited',
];

const departmentNames = ['Accounts', 'IT', 'Director', 'Office Boy', 'Management'];

const designationNames = [
  'Accountant',
  'Senior Accountant',
  'Software Developer',
  'Software Developer Intern',
  'Accounts Intern',
  'Office Boy',
  'Director',
  'Receptionist',
  'Admin Executive',
  'Web Designer',
];

const defaultOptionOrder = new Map([
  [Company, companyNames],
  [Department, departmentNames],
  [Designation, designationNames],
]);

const departmentSchedule = (name) => name === 'IT' ? [1, 2, 3, 4, 5] : [1, 2, 3, 4, 5, 6];
const optionFields = '_id name isActive workingDays';

async function insertMissingOptions(model, options) {
  await model.init();
  const seed = { _id: model.modelName };
  if (await OrganizationSeed.exists(seed)) return;

  const now = new Date();

  await model.bulkWrite(options.map(({ name, ...fields }) => ({
    updateOne: {
      filter: { name },
      update: { $setOnInsert: { ...fields, isActive: true, createdAt: now, updatedAt: now } },
      upsert: true,
      timestamps: false,
    },
  })));
  await OrganizationSeed.updateOne(seed, { $setOnInsert: seed }, { upsert: true });
}

export async function initializeOrganizationOptions() {
  await Promise.all([
    insertMissingOptions(Company, companyNames.map((name) => ({ name }))),
    insertMissingOptions(Department, departmentNames.map((name) => ({
      name,
      workingDays: departmentSchedule(name),
    }))),
    insertMissingOptions(Designation, designationNames.map((name) => ({ name }))),
  ]);
}

export async function listActiveOptions(model) {
  const options = await model.find({ isActive: true }).select('_id name').sort({ name: 1 }).lean();
  const optionsByName = new Map(options.map((option) => [option.name, option]));
  const orderedOptions = [];

  for (const name of defaultOptionOrder.get(model)) {
    if (optionsByName.has(name)) {
      orderedOptions.push(optionsByName.get(name));
      optionsByName.delete(name);
    }
  }

  return [...orderedOptions, ...optionsByName.values()];
}

function sameWeekdays(first, second) {
  return first?.length === second.length && second.every((day) => first.includes(day));
}

function duplicateName(error) {
  if (error.code === 11000 && error.keyPattern?.name) {
    throw new AppError('An organization option with this name already exists', 409);
  }
  throw error;
}

function optionResponse({ _id, name, isActive, workingDays }) {
  return { _id, name, isActive, workingDays };
}

export async function createOption(model, input) {
  const { name, workingDays } = input;
  const fields = { ...input };
  if (model === Department) {
    const schedule = departmentSchedule(name);
    if (workingDays && !sameWeekdays(workingDays, schedule)) {
      throw new AppError('IT works Monday to Friday and other departments Monday to Saturday', 400);
    }
    fields.workingDays = schedule;
  }

  await model.init();
  const option = await model.create(fields).catch(duplicateName);
  return optionResponse(option);
}

export async function updateOption(model, id, { workingDays, ...changes }) {
  const current = await model.findById(id).select(optionFields).lean();
  if (!current) throw new AppError('Organization option not found', 404);

  // Existing Leave records depend on the stored department schedule.
  if (workingDays && !sameWeekdays(current.workingDays, workingDays)) {
    throw new AppError('Existing department schedules cannot be changed until historical handling is defined', 409);
  }
  if (!Object.keys(changes).length) return optionResponse(current);

  const option = await model.findOneAndUpdate(
    { _id: id, name: current.name },
    { $set: changes },
    { returnDocument: 'after', runValidators: true },
  ).select(optionFields).lean().catch(duplicateName);
  if (!option) throw new AppError('Organization option changed during the update. Try again', 409);
  return optionResponse(option);
}

export async function deleteOption(model, id) {
  const current = await model.findById(id).select('name +registrationRevision +pendingRegistrations').lean();
  if (!current) throw new AppError('Organization option not found', 404);

  const field = Object.keys(organizationModels).find((key) => organizationModels[key] === model);
  if (current.pendingRegistrations > 0 || await Employee.exists({ [field]: id })) {
    throw new AppError('Organization option is in use. Deactivate it to hide it from signup', 409);
  }

  // Signup or profile edits change this revision before saving a new reference.
  const result = await model.deleteOne({ _id: id, registrationRevision: current.registrationRevision ?? null });
  if (!result.deletedCount) throw new AppError('Organization option changed during deletion. Try again', 409);
}

export async function withActiveOrganizationOptions(input, save) {
  const reserved = [];
  const writeOptions = { timestamps: false };

  try {
    for (const [field, model] of Object.entries(organizationModels)) {
      const id = input[field];
      if (id === undefined) continue;
      const result = await model.updateOne({ _id: id, isActive: true }, {
        $set: { registrationRevision: new Types.ObjectId() },
        $inc: { pendingRegistrations: 1 },
      }, writeOptions);
      if (!result.matchedCount) {
        throw new AppError('Validation failed', 400, [{ field, message: 'Select an active option' }]);
      }
      reserved.push({ model, id });
    }
    return await save();
  } finally {
    const results = await Promise.allSettled(reserved.map(({ model, id }) => (
      model.updateOne({ _id: id }, { $inc: { pendingRegistrations: -1 } }, writeOptions)
    )));
    if (results.some(({ status }) => status === 'rejected')) {
      console.error('Could not release an organization option reservation');
    }
  }
}
