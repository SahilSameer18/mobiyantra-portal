import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { env } from "../../config/env.js";
import { sendLeaveDecisionEmail } from "../../config/mail.js";
import { AppError } from "../../utils/AppError.js";
import { Leave } from "./leave.model.js";
import { buildLeaveDecisionEmail } from "./leave-email.template.js";

const leaseMs = 120_000;
const maxAttempts = 5;

function failedDelivery(error, attempts, now) {
  // Only a definite SMTP rejection or a failure before message submission is safe
  // to retry. A dropped connection after DATA may already have delivered the mail.
  const response = error.responseCode;
  const definiteRejection =
    Number.isInteger(response) && response >= 400 && response < 600;
  const beforeSubmission =
    /^(CONN|EHLO|HELO|STARTTLS|AUTH|MAIL FROM|RCPT TO)$/i.test(
      error.command ?? "",
    ) || ["EDNS", "EAUTH", "EENVELOPE"].includes(error.code);
  if (!definiteRejection && !beforeSubmission)
    return { status: "uncertain", failureCode: "outcome_unknown" };
  if (
    response >= 500 ||
    error.code === "EAUTH" ||
    (error.code === "EENVELOPE" && !definiteRejection) ||
    attempts >= maxAttempts
  ) {
    return {
      status: "failed",
      failureCode: definiteRejection ? "rejected" : "delivery_failed",
    };
  }
  return {
    status: "queued",
    failureCode: "delivery_failed",
    nextAttemptAt: new Date(
      now.getTime() + Math.min(60_000 * 2 ** (attempts - 1), 15 * 60_000),
    ),
  };
}

// Trusted internal worker, optionally scoped to one exact ID for controlled recovery/testing.
// No SMTP call or worker state write can roll back/repeat the business decision.
export async function processLeaveDecisionEmails(
  { requestId, limit = 10 } = {},
  { sendEmail = sendLeaveDecisionEmail, now = new Date() } = {},
) {
  if (
    (requestId !== undefined && !mongoose.isObjectIdOrHexString(requestId)) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 25 ||
    !(now instanceof Date) ||
    !Number.isFinite(now.getTime())
  ) {
    throw new AppError("Invalid Leave email worker scope", 400);
  }
  const result = {
    sent: 0,
    retried: 0,
    failed: 0,
    uncertain: 0,
    disabled: !sendEmail,
  };
  if (!sendEmail) return result;
  const scope = {
    ...(requestId ? { _id: requestId } : {}),
    status: { $in: ["approved", "rejected"] },
  };
  // A dead/slow sender may have handed the message to SMTP already. Never reclaim
  // and blindly resend its expired lease; retain it for operator reconciliation.
  const expired = await Leave.updateMany(
    {
      ...scope,
      "decisionEmail.status": "sending",
      "decisionEmail.leaseUntil": { $lte: now },
    },
    {
      $set: {
        "decisionEmail.status": "uncertain",
        "decisionEmail.failureCode": "outcome_unknown",
        "decisionEmail.claimToken": null,
        "decisionEmail.leaseUntil": null,
      },
    },
    { timestamps: false },
  );
  result.uncertain += expired.modifiedCount;

  for (let count = 0; count < limit; count++) {
    const token = randomUUID();
    const claimedAt = new Date(Math.max(now.getTime(), Date.now()));
    const leave = await Leave.findOneAndUpdate(
      {
        ...scope,
        "decisionEmail.status": "queued",
        "decisionEmail.nextAttemptAt": { $lte: now },
        "decisionEmail.attempts": { $lt: maxAttempts },
      },
      {
        $set: {
          "decisionEmail.status": "sending",
          "decisionEmail.claimToken": token,
          "decisionEmail.leaseUntil": new Date(claimedAt.getTime() + leaseMs),
        },
        $inc: { "decisionEmail.attempts": 1 },
      },
      {
        returnDocument: "after",
        sort: { "decisionEmail.nextAttemptAt": 1, _id: 1 },
        timestamps: false,
      },
    )
      .select(
        "type status startDate endDate days decidedAt remark +decisionEmail",
      )
      .lean();
    if (!leave) break;

    let message;
    let outcome;
    try {
      message = buildLeaveDecisionEmail({
        to: leave.decisionEmail.to,
        fullName: leave.decisionEmail.fullName,
        type: leave.type,
        status: leave.status,
        startDate: leave.startDate,
        endDate: leave.endDate,
        days: leave.days,
        decidedAt: leave.decidedAt,
        remark: leave.remark ?? null,
        portalUrl: env.CLIENT_ORIGIN,
      });
    } catch {
      outcome = { status: "failed", failureCode: "invalid_message" };
    }
    if (message) {
      try {
        await sendEmail({
          ...message,
          messageId: `<leave-${leave._id}-${leave.status}@${env.SMTP_FROM?.split("@")[1] ?? "hrms.invalid"}>`,
        });
        outcome = { status: "sent", sentAt: new Date(), failureCode: null };
      } catch (error) {
        outcome = failedDelivery(error, leave.decisionEmail.attempts, now);
      }
    }
    // Keep acknowledgement writes outside the SMTP catch. An unknown DB outcome
    // must not be misclassified as a safe delivery failure and sent twice.
    const fields = {
      claimToken: null,
      leaseUntil: null,
      nextAttemptAt: null,
      ...outcome,
    };
    const saved = await Leave.updateOne(
      {
        _id: leave._id,
        "decisionEmail.status": "sending",
        "decisionEmail.claimToken": token,
      },
      {
        $set: Object.fromEntries(
          Object.entries(fields).map(([key, value]) => [
            `decisionEmail.${key}`,
            value,
          ]),
        ),
      },
      { timestamps: false, runValidators: true },
    );
    if (!saved.matchedCount) result.uncertain++;
    else result[outcome.status === "queued" ? "retried" : outcome.status]++;
  }
  return result;
}

export function startLeaveDecisionEmailWorker() {
  if (!env.LEAVE_EMAIL_ENABLED) return () => {};
  if (!sendLeaveDecisionEmail) {
    console.warn(
      "Leave email delivery is not configured; queued decisions will be retained",
    );
    return () => {};
  }
  let stopped = false;
  let timer;
  async function run() {
    try {
      await processLeaveDecisionEmails();
    } catch {
      console.error(
        "Leave email delivery worker failed; delivery state retained",
      );
    } finally {
      if (!stopped) timer = setTimeout(run, 30_000).unref();
    }
  }
  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
