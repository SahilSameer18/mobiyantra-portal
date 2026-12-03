import { Company, Department, Designation } from './organizations.model.js';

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

async function insertMissingOptions(model, options) {
  await model.init();
  const now = new Date();

  await model.bulkWrite(options.map(({ name, ...fields }) => ({
    updateOne: {
      filter: { name },
      update: { $setOnInsert: { ...fields, isActive: true, createdAt: now, updatedAt: now } },
      upsert: true,
      timestamps: false,
    },
  })));
}

export async function initializeOrganizationOptions() {
  await Promise.all([
    insertMissingOptions(Company, companyNames.map((name) => ({ name }))),
    insertMissingOptions(Department, departmentNames.map((name) => ({
      name,
      workingDays: name === 'IT' ? [1, 2, 3, 4, 5] : [1, 2, 3, 4, 5, 6],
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
