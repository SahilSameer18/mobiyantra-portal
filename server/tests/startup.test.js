import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

function run(code) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: '3000',
      MONGODB_URI: 'mongodb://127.0.0.1:27017/hrms_test',
      CLIENT_ORIGIN: 'http://localhost:5173',
      LEAVE_EMAIL_ENABLED: 'true',
      SMTP_HOST: 'smtp.example.test',
      SMTP_FROM: 'no-reply@example.test',
      SMTP_USER: 'fixture-user',
      SMTP_PASSWORD: 'fixture-password',
    },
    encoding: 'utf8',
    timeout: 15000,
  });
}

test('startup connects before listening and serves the health endpoint', () => {
  const result = run(`
    import assert from 'node:assert/strict';
    import { once } from 'node:events';
    import mongoose from 'mongoose';
    import app from './src/app.js';
    import { Attendance } from './src/modules/attendance/attendance.model.js';
    import { Employee } from './src/modules/employees/employee.model.js';
    import { Payslip } from './src/modules/payslips/payslip.model.js';
    import { Leave } from './src/modules/leave/leave.model.js';
    import { Company, Department, Designation, OrganizationSeed } from './src/modules/organizations/organizations.model.js';
    let connected = false;
    let server;
    let attendanceChecks = 0;
    let emailChecks = 0;
    let payslipIndexesReady = false;
    const initializedOptions = new Set();
    const seeds = new Set();
    mongoose.connect = async () => { connected = true; };
    Employee.aggregate = () => ({ cursor: async function* () {} });
    Attendance.updateMany = async () => {
      assert.equal(connected, true);
      assert.equal(server.listening, true);
      attendanceChecks++;
    };
    Leave.updateMany = async () => {
      assert.equal(connected, true);
      assert.equal(server.listening, true);
      emailChecks++;
      return { modifiedCount: 0 };
    };
    Leave.findOneAndUpdate = () => ({ select: () => ({ lean: async () => null }) });
    OrganizationSeed.exists = async ({ _id }) => seeds.has(_id);
    OrganizationSeed.updateOne = async ({ _id }) => seeds.add(_id);
    for (const model of [Company, Department, Designation]) {
      model.init = async () => { assert.equal(connected, true); };
      model.bulkWrite = async (operations) => {
        assert.ok(operations.every(({ updateOne }) => updateOne.upsert));
        initializedOptions.add(model.modelName);
      };
    }
    Payslip.init = async () => {
      assert.equal(connected, true);
      assert.equal(initializedOptions.size, 3);
      payslipIndexesReady = true;
    };
    const listen = app.listen.bind(app);
    app.listen = (port, callback) => {
      assert.equal(port, 3000);
      assert.equal(connected, true);
      assert.equal(initializedOptions.size, 3);
      assert.equal(seeds.size, 3);
      assert.equal(payslipIndexesReady, true);
      // Use a free test port instead of taking the developer's port 3000.
      server = listen(0, '127.0.0.1', callback);
      return server;
    };
    await import('./server.js');
    if (!server.listening) await once(server, 'listening');
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/health');
    assert.equal(response.status, 200);
    assert.equal((await response.json()).message, 'Server is running');
    assert.equal(attendanceChecks, 1);
    assert.equal(emailChecks, 1);
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('a failed database connection prevents listening and exits unsuccessfully', () => {
  const result = run(`
    import assert from 'node:assert/strict';
    import mongoose from 'mongoose';
    import app from './src/app.js';
    mongoose.connect = async () => { throw new Error('private connection details'); };
    app.listen = () => { console.error('Unexpected listener'); process.exit(2); };
    await import('./server.js');
  `);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes('Server startup failed'));
  assert.ok(!result.stderr.includes('private connection details'));
  assert.ok(!result.stderr.includes('Unexpected listener'));
});

test('a failed Payslip index initialization prevents listening without exposing database details', () => {
  const result = run(`
    import mongoose from 'mongoose';
    import app from './src/app.js';
    import { Payslip } from './src/modules/payslips/payslip.model.js';
    import { Company, Department, Designation, OrganizationSeed } from './src/modules/organizations/organizations.model.js';
    mongoose.connect = async () => {};
    OrganizationSeed.exists = async () => false;
    OrganizationSeed.updateOne = async () => {};
    for (const model of [Company, Department, Designation]) {
      model.init = async () => {};
      model.bulkWrite = async () => {};
    }
    Payslip.init = async () => {
      console.log('Payslip index initialization attempted');
      throw new Error('private database index details');
    };
    app.listen = () => { console.error('Unexpected listener'); process.exit(2); };
    await import('./server.js');
  `);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stdout.includes('Payslip index initialization attempted'));
  assert.ok(result.stderr.includes('Server startup failed'));
  assert.ok(!result.stderr.includes('private database index details'));
  assert.ok(!result.stderr.includes('Unexpected listener'));
});
