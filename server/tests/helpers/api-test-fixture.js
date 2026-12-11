import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, beforeEach, mock } from 'node:test';
import bcrypt from 'bcryptjs';
import { Types } from 'mongoose';
import nodemailer from 'nodemailer';

const origin = 'http://localhost:5173';
Object.assign(process.env, {
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1:27017/hrms_test',
  CLIENT_ORIGIN: origin,
  JWT_SECRET: 'ab'.repeat(32),
  SMTP_HOST: 'mail.example.test',
  SMTP_PORT: '587',
  SMTP_FROM: 'hrms@example.test',
  SMTP_USER: 'test',
  SMTP_PASSWORD: 'test-only',
});

const deliveries = [];
mock.method(nodemailer, 'createTransport', () => ({
  async sendMail(message) {
    deliveries.push(message);
  },
}));

const { default: app } = await import('../../src/app.js');
const { Employee } = await import('../../src/modules/employees/employee.model.js');
const { AuthSession } = await import('../../src/modules/auth/auth.model.js');
const { Company, Department, Designation } = await import('../../src/modules/organizations/organizations.model.js');

const password = 'Employee-test-password-2026';
const passwordHash = await bcrypt.hash(password, 4);
const adminEmail = 'admin@example.test';
const employeeEmail = 'employee@example.test';
const organizationOptions = [
  [Company, 'companies', 'company', 'Mobiyantra Private Limited'],
  [Department, 'departments', 'department', 'IT'],
  [Designation, 'designations', 'designation', 'Software Developer'],
].map(([model, route, field, name]) => ({
  model, route, field, records: new Map(),
  record: { _id: new Types.ObjectId().toString(), name, isActive: true },
}));
const signupBody = {
  fullName: 'Test Employee', email: employeeEmail, phone: '9876543210',
  dateOfBirth: '2000-02-29', gender: 'other', password, confirmPassword: password,
  ...Object.fromEntries(organizationOptions.map(({ field, record }) => [field, record._id])),
};

const employees = new Map();
const sessions = new Map();
let server;
let baseUrl;

function matches(record, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === '$or') return expected.some((branch) => matches(record, branch));
    const actual = key.split('.').reduce((value, part) => value?.[part], record);
    if (expected instanceof RegExp) return typeof actual === 'string' && expected.test(actual);
    if (expected && Object.hasOwn(expected, '$in')) return expected.$in.some((value) => matches(record, { [key]: value }));
    if (expected && Object.hasOwn(expected, '$gt')) return actual > expected.$gt;
    if (expected && Object.hasOwn(expected, '$lt')) return actual < expected.$lt;
    if (expected && Object.hasOwn(expected, '$lte')) return actual <= expected.$lte;
    if (expected && Object.hasOwn(expected, '$exists')) return (actual !== undefined) === expected.$exists;
    if (actual instanceof Types.ObjectId || expected instanceof Types.ObjectId) {
      return String(actual) === String(expected);
    }
    return actual === expected || (expected === null && actual === undefined);
  });
}

function query(records) {
  return {
    select(fields) {
      const selection = fields.split(' ');
      // A Mongoose selection containing only "+" fields adds them to the default projection.
      if (selection.every((field) => field.startsWith('+'))) return this;
      const keys = ['_id', ...selection.map((field) => field.replace(/^\+/, ''))];
      records = records.map((record) => Object.fromEntries(
        keys.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]]),
      ));
      return this;
    },
    populate(paths) {
      records = records.map((record) => {
        const populated = { ...record };
        for (const { path, select } of paths) {
          const source = path === 'employeeId' ? employees : organizationOptions.find(({ field }) => field === path).records;
          const option = source.get(record[path]);
          populated[path] = option ? { _id: option._id, [select]: option[select] } : null;
        }
        return populated;
      });
      return this;
    },
    sort() { return this; },
    skip(count) { records = records.slice(count); return this; },
    limit(count) { records = records.slice(0, count); return this; },
    async lean() { return records; },
  };
}

function first(records, filter) {
  const result = query([...records.values()].filter((record) => matches(record, filter)).slice(0, 1));
  return {
    select(fields) { result.select(fields); return this; },
    populate(paths) { result.populate(paths); return this; },
    async lean() { return (await result.lean())[0] ?? null; },
  };
}

function update(record, { $set = {}, $inc = {}, $unset = {} }) {
  Object.assign(record, $set);
  for (const [key, value] of Object.entries($inc)) record[key] = (record[key] ?? 0) + value;
  for (const key of Object.keys($unset)) delete record[key];
}

function addEmployee(fields = {}) {
  const employee = { _id: new Types.ObjectId().toString(), fullName: 'Test Employee',
    email: employeeEmail, role: 'employee', status: 'active', passwordHash, passwordVersion: 0,
    isLoggedIn: false, ...fields };
  employees.set(employee._id, employee);
  return employee;
}

before(async () => {
  // Exercise the real routes, services and tokens with test-only database operations.
  for (const { model, records } of organizationOptions) {
    mock.method(model, 'init', async () => {});
    mock.method(model, 'exists', (filter) => first(records, filter).select('_id').lean());
    mock.method(model, 'find', (filter) => query([...records.values()].filter((record) => matches(record, filter))));
    mock.method(model, 'findById', (id) => first(records, { _id: id }));
    mock.method(model, 'create', async (fields) => {
      if ([...records.values()].some(({ name }) => name === fields.name)) {
        throw Object.assign(new Error('Duplicate organization name'), { code: 11000, keyPattern: { name: 1 } });
      }
      const record = { _id: new Types.ObjectId().toString(), isActive: true, ...fields };
      records.set(record._id, record);
      return record;
    });
    mock.method(model, 'findOneAndUpdate', (filter, { $set }) => {
      const record = records.get(filter._id);
      if (!record || !matches(record, filter)) return first(new Map(), filter);
      if ($set.name && [...records.values()].some(({ _id, name }) => _id !== record._id && name === $set.name)) {
        return { select() { return this; }, async lean() {
          throw Object.assign(new Error('Duplicate organization name'), { code: 11000, keyPattern: { name: 1 } });
        } };
      }
      Object.assign(record, $set);
      return first(records, { _id: filter._id });
    });
    mock.method(model, 'updateOne', async (filter, changes) => {
      const record = records.get(String(filter._id));
      if (!record || !matches(record, filter)) return { matchedCount: 0 };
      update(record, changes);
      return { matchedCount: 1 };
    });
    mock.method(model, 'deleteOne', async (filter) => {
      const record = records.get(String(filter._id));
      if (!record || !matches(record, filter)) return { deletedCount: 0 };
      records.delete(record._id);
      return { deletedCount: 1 };
    });
  }
  mock.method(Employee, 'init', async () => {});
  mock.method(Employee, 'create', async (fields) => {
    if ([...employees.values()].some(({ email }) => email === fields.email)) {
      throw Object.assign(new Error('Duplicate test email'), { code: 11000, keyPattern: { email: 1 } });
    }
    return addEmployee(fields);
  });
  mock.method(Employee, 'findById', (id) => first(employees, { _id: String(id) }));
  mock.method(Employee, 'findOne', (filter) => first(employees, filter));
  mock.method(Employee, 'find', (filter) => query([...employees.values()].filter((record) => matches(record, filter))));
  mock.method(Employee, 'exists', (filter) => first(employees, filter).select('_id').lean());
  mock.method(Employee, 'findOneAndUpdate', (filter, changes, options) => {
    const record = [...employees.values()].find((item) => matches(item, filter));
    if (!record) return first(new Map(), filter);
    const previous = { ...record };
    update(record, changes);
    const returned = options?.returnDocument === 'after' ? record : previous;
    return first(new Map([[record._id, returned]]), { _id: record._id });
  });
  mock.method(Employee, 'updateOne', async (filter, changes) => {
    const record = [...employees.values()].find((item) => matches(item, filter));
    if (!record) return { matchedCount: 0, modifiedCount: 0 };
    update(record, changes);
    return { matchedCount: 1, modifiedCount: 1 };
  });
  mock.method(Employee, 'aggregate', async ([{ $match }]) => {
    const record = employees.get(String($match._id));
    const hasSession = record.status === 'active' && [...sessions.values()].some((session) => matches(session, {
      employeeId: record._id, passwordVersion: record.passwordVersion, expiresAt: { $gt: new Date() },
    }));
    return [{ hasSession }];
  });
  mock.method(AuthSession.prototype, 'save', async function () {
    sessions.set(this._id.toString(), this.toObject());
    return this;
  });
  mock.method(AuthSession, 'findOne', (filter) => first(sessions, filter));
  mock.method(AuthSession, 'deleteOne', async (filter) => {
    const session = [...sessions.values()].find((record) => matches(record, filter));
    return { deletedCount: session && sessions.delete(session._id.toString()) ? 1 : 0 };
  });
  mock.method(AuthSession, 'updateOne', async (filter, changes) => {
    const session = [...sessions.values()].find((record) => matches(record, filter));
    if (!session) return { modifiedCount: 0 };
    update(session, changes);
    return { modifiedCount: 1 };
  });

  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;
});

beforeEach(() => {
  employees.clear();
  sessions.clear();
  deliveries.length = 0;
  for (const { records, record } of organizationOptions) {
    records.clear();
    records.set(record._id, { ...record });
  }
});

after(async () => {
  if (server) {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
  mock.restoreAll();
});

function sendRequest(path, { method = 'GET', body, cookies = {}, requestOrigin } = {}) {
  const headers = {};
  const multipart = body instanceof FormData;
  if (body !== undefined && !multipart) headers['Content-Type'] = 'application/json';
  if (Object.keys(cookies).length) headers.Cookie = Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join('; ');
  if (requestOrigin) headers.Origin = requestOrigin;

  return fetch(baseUrl + path, { method, headers, body: multipart ? body : JSON.stringify(body) });
}

async function request(path, status, options) {
  const response = await sendRequest(path, options);
  const json = await response.json();
  assert.equal(response.status, status, `${options?.method ?? 'GET'} ${path}: ${JSON.stringify(json)}`);
  const setCookies = response.headers.getSetCookie();
  const responseCookies = Object.fromEntries(setCookies.map((cookie) => cookie.split(';', 1)[0].split('=')));
  return { json, cookies: responseCookies, setCookies };
}

function login(status, email = employeeEmail, suppliedPassword = password) {
  return request('/auth/login', status, { method: 'POST', body: { email, password: suppliedPassword } });
}

export {
  addEmployee, adminEmail, deliveries, employeeEmail, employees, first, login, matches,
  organizationOptions, origin, password, query, request, sendRequest, sessions, signupBody,
};
