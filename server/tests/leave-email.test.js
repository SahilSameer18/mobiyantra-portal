import assert from 'node:assert/strict';
import test from 'node:test';
import { Leave } from '../src/modules/leave/leave.model.js';
import { buildLeaveDecisionEmail } from '../src/modules/leave/leave-email.template.js';
import { processLeaveDecisionEmails } from '../src/modules/leave/leave-email.service.js';

const requestId = '500000000000000000000001';
const now = new Date('2030-01-01T10:00:00.000Z');
const details = {
  to: 'fictional@example.test', fullName: 'Fictional Employee', type: 'paid', status: 'approved',
  startDate: '2030-01-07', endDate: '2030-01-08', days: 2, decidedAt: now, remark: null,
  portalUrl: 'https://portal.example.test',
};

test('approval and rejection templates are readable HTML/plain text without private reasons or external assets', () => {
  for (const status of ['approved', 'rejected']) {
    const mail = buildLeaveDecisionEmail({ ...details, status });
    assert.equal(mail.to, details.to);
    assert.ok(mail.subject.includes(`Leave ${status}`));
    assert.ok(mail.text.includes('2 working days'));
    assert.ok(mail.text.includes('IST'));
    assert.ok(mail.html.includes('Open work portal'));
    assert.ok(!mail.html.includes('Admin remark'));
    assert.ok(!/<script|<img|<iframe|<form|<link/i.test(mail.html));
    assert.ok(!mail.html.includes('reason'));
  }
  const singular = buildLeaveDecisionEmail({ ...details, days: 1, type: 'permission', fullName: null });
  assert.ok(singular.text.includes('1 working day\n'));
  assert.ok(singular.subject.includes('Permission Leave'));
});

test('names and Admin remarks cannot inject HTML; multiline remarks have a plain-text fallback', () => {
  const mail = buildLeaveDecisionEmail({ ...details, fullName: '<img src=x onerror=alert(1)>', remark: 'First line\n<script>alert("x")</script>' });
  assert.ok(!mail.html.includes('<script>'));
  assert.ok(!mail.html.includes('<img'));
  assert.ok(mail.html.includes('&lt;script&gt;'));
  assert.ok(mail.html.includes('First line<br>'));
  assert.ok(mail.text.includes('Admin remark: First line\n<script>'));
});

test('invalid recipients, header injection, unsupported states and unsafe links are rejected', () => {
  for (const patch of [{ to: 'bad' }, { to: 'a@example.test\r\nBcc:b@example.test' }, { status: 'pending' },
    { type: 'wfh' }, { days: 0 }, { startDate: '2030-02-30' }, { endDate: '2029-01-01' },
    { portalUrl: 'javascript:alert(1)' }, { portalUrl: 'https://user:secret@example.test' },
    { decidedAt: new Date('bad') }, { reason: 'Private reason must not be accepted' }]) {
    assert.throws(() => buildLeaveDecisionEmail({ ...details, ...patch }), error => error.statusCode === 409);
  }
});

function setup(t, { status = 'queued', attempts = 0, ackFailure = false, ackLost = false } = {}) {
  const state = { row: { _id: requestId, ...details, updatedAt: now,
    decisionEmail: { status, to: details.to, fullName: details.fullName, attempts, nextAttemptAt: now,
      claimToken: status === 'sending' ? 'old-token' : null, leaseUntil: now },
  }, claims: 0 };
  const apply = update => {
    for (const [key, value] of Object.entries(update.$set ?? {})) state.row.decisionEmail[key.split('.')[1]] = value;
  };
  t.mock.method(Leave, 'updateMany', async (filter, update, options) => {
    assert.equal(options.timestamps, false);
    assert.ok(filter.status.$in.includes(state.row.status));
    if (state.row.decisionEmail.status !== 'sending' || state.row.decisionEmail.leaseUntil > now) return { modifiedCount: 0 };
    apply(update); return { modifiedCount: 1 };
  });
  t.mock.method(Leave, 'findOneAndUpdate', (filter, update, options) => {
    assert.equal(options.timestamps, false);
    assert.equal(filter._id, requestId);
    assert.equal(filter['decisionEmail.status'], 'queued');
    let result = null;
    const job = state.row.decisionEmail;
    if (job.status === 'queued' && job.nextAttemptAt <= filter['decisionEmail.nextAttemptAt'].$lte && job.attempts < filter['decisionEmail.attempts'].$lt) {
      apply(update); job.attempts++; state.claims++;
      result = structuredClone(state.row);
    }
    const query = Promise.resolve(result);
    query.select = () => query;
    query.lean = () => query;
    return query;
  });
  t.mock.method(Leave, 'updateOne', async (filter, update, options) => {
    assert.equal(options.timestamps, false);
    assert.equal(filter['decisionEmail.status'], 'sending');
    if (ackFailure) throw new Error('Acknowledgement unavailable');
    if (ackLost) { state.row.decisionEmail.status = 'uncertain'; return { matchedCount: 0 }; }
    assert.equal(filter['decisionEmail.claimToken'], state.row.decisionEmail.claimToken);
    apply(update); return { matchedCount: 1 };
  });
  return state;
}

test('successful delivery records private acknowledgement once and keeps the decision timestamp', async t => {
  const state = setup(t);
  let calls = 0;
  const sendEmail = async mail => { calls++; assert.equal(mail.to, details.to); assert.match(mail.messageId, /leave-500000000000000000000001-approved@/); };
  const result = await processLeaveDecisionEmails({ requestId }, { sendEmail, now });
  assert.equal(result.sent, 1);
  await processLeaveDecisionEmails({ requestId }, { sendEmail, now });
  assert.equal(calls, 1);
  assert.equal(state.row.status, 'approved');
  assert.equal(state.row.updatedAt, now);
  assert.equal(state.row.decisionEmail.status, 'sent');
  assert.equal(Leave.schema.path('decisionEmail').options.select, false);
});

test('two concurrent workers claim the same job only once', async t => {
  const state = setup(t);
  let calls = 0;
  await Promise.all([0, 1].map(() => processLeaveDecisionEmails({ requestId }, { sendEmail: async () => { calls++; }, now })));
  assert.equal(calls, 1);
  assert.equal(state.claims, 1);
});

test('definite temporary SMTP refusal is queued with backoff; early polling does not resend', async t => {
  const state = setup(t);
  let calls = 0;
  const sendEmail = async () => { calls++; throw Object.assign(new Error('Private SMTP detail'), { responseCode: 451, command: 'DATA' }); };
  const result = await processLeaveDecisionEmails({ requestId }, { sendEmail, now });
  assert.equal(result.retried, 1);
  assert.equal(state.row.decisionEmail.status, 'queued');
  assert.ok(state.row.decisionEmail.nextAttemptAt > now);
  await processLeaveDecisionEmails({ requestId }, { sendEmail, now });
  assert.equal(calls, 1);
  assert.equal(state.row.decisionEmail.failureCode, 'delivery_failed');
  assert.ok(!JSON.stringify(state.row).includes('Private SMTP detail'));
});

test('permanent rejection and exhausted safe retries stop without changing Leave state', async t => {
  const state = setup(t, { attempts: 4 });
  const result = await processLeaveDecisionEmails({ requestId }, { now,
    sendEmail: async () => { throw Object.assign(new Error('Not accepted'), { responseCode: 451 }); },
  });
  assert.equal(result.failed, 1);
  assert.equal(state.row.decisionEmail.attempts, 5);
  assert.equal(state.row.status, 'approved');
});

test('ambiguous SMTP outcome is held and never automatically retried', async t => {
  const state = setup(t);
  let calls = 0;
  const sendEmail = async () => { calls++; throw Object.assign(new Error('Connection lost after DATA'), { code: 'ETIMEDOUT', command: 'DATA' }); };
  const result = await processLeaveDecisionEmails({ requestId }, { sendEmail, now });
  assert.equal(result.uncertain, 1);
  await processLeaveDecisionEmails({ requestId }, { sendEmail, now });
  assert.equal(calls, 1);
  assert.equal(state.row.decisionEmail.failureCode, 'outcome_unknown');
});

test('expired sending claims are held, not reclaimed after a crash', async t => {
  const state = setup(t, { status: 'sending' });
  const result = await processLeaveDecisionEmails({ requestId }, { now, sendEmail: async () => assert.fail('No resend') });
  assert.equal(result.uncertain, 1);
  assert.equal(state.row.decisionEmail.status, 'uncertain');
  assert.equal(state.claims, 0);
});

test('invalid stored recipient fails privately without attempting SMTP', async t => {
  const state = setup(t);
  state.row.decisionEmail.to = null;
  const result = await processLeaveDecisionEmails({ requestId }, { now, sendEmail: async () => assert.fail('Invalid recipient') });
  assert.equal(result.failed, 1);
  assert.equal(state.row.decisionEmail.failureCode, 'invalid_message');
});

test('unknown DB acknowledgement is not treated as a resendable SMTP failure', async t => {
  const state = setup(t, { ackFailure: true });
  let calls = 0;
  await assert.rejects(processLeaveDecisionEmails({ requestId }, { now, sendEmail: async () => { calls++; } }), /Acknowledgement unavailable/);
  assert.equal(calls, 1);
  assert.equal(state.row.decisionEmail.status, 'sending');
});

test('a fenced late acknowledgement cannot overwrite an uncertain state', async t => {
  setup(t, { ackLost: true });
  const result = await processLeaveDecisionEmails({ requestId }, { now, sendEmail: async () => {} });
  assert.equal(result.uncertain, 1);
});

test('missing SMTP retains queued work; invalid worker scopes fail before delivery', async t => {
  const state = setup(t);
  const result = await processLeaveDecisionEmails({ requestId }, { now, sendEmail: null });
  assert.equal(result.disabled, true);
  assert.equal(state.claims, 0);
  for (const input of [{ requestId: 'bad' }, { limit: 0 }, { limit: 26 }]) {
    await assert.rejects(processLeaveDecisionEmails(input, { sendEmail: null }), error => error.statusCode === 400);
  }
});
