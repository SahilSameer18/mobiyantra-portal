import { parseLeaveDecisionEmail } from "./leave.validation.js";

const escapeHtml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[character],
  );
const formatDate = (value) =>
  new Intl.DateTimeFormat("en-IN", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${value}T00:00:00.000Z`));

// Inline styles and presentation tables work without scripts, remote images or web fonts.
export function buildLeaveDecisionEmail(input) {
  const data = parseLeaveDecisionEmail(input);
  const approved = data.status === "approved";
  const status = approved ? "Approved" : "Rejected";
  const type = data.type === "paid" ? "Paid Leave" : "Permission Leave";
  const color = approved ? "#176749" : "#a83232";
  const tint = approved ? "#eaf6ef" : "#fff0ee";
  const greeting = data.fullName ? `Hello ${data.fullName},` : "Hello,";
  const dates = `${formatDate(data.startDate)} – ${formatDate(data.endDate)}`;
  const duration = `${data.days} working ${data.days === 1 ? "day" : "days"}`;
  const decidedAt =
    new Intl.DateTimeFormat("en-IN", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "Asia/Kolkata",
    }).format(data.decidedAt) + " IST";
  const message = approved
    ? "Your leave request has been approved. Please arrange any necessary handover before your leave begins."
    : "Your leave request has been rejected. You can review the decision in the portal or contact HR if you need clarification.";
  const subject = `Leave ${data.status} — ${type} | Mobiyantra Work Portal`;
  const text = [
    greeting,
    "",
    message,
    "",
    `Status: ${status}`,
    `Leave type: ${type}`,
    `Dates: ${dates}`,
    `Duration: ${duration}`,
    `Decision: ${decidedAt}`,
    ...(data.remark ? ["", `Admin remark: ${data.remark}`] : []),
    "",
    `Open work portal: ${data.portalUrl}`,
    "",
    "This is an automated update from Mobiyantra Work Portal. For questions, contact your HR team.",
  ].join("\n");
  const row = (label, value) =>
    `<tr><td style="padding:12px 16px;border-bottom:1px solid #e8edf2;color:#526174;font-size:14px;vertical-align:top;width:32%">${label}</td><td style="padding:12px 16px;border-bottom:1px solid #e8edf2;color:#172b46;font-size:14px;font-weight:600">${escapeHtml(value)}</td></tr>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#f2f5f8;font-family:Arial,Helvetica,sans-serif;color:#172b46">
<div style="display:none;max-height:0;overflow:hidden">Your ${escapeHtml(type)} request has been ${data.status}. ${escapeHtml(duration)}.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f5f8"><tr><td align="center" style="padding:32px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid #e0e7ee;border-radius:12px;overflow:hidden">
<tr><td style="padding:24px 28px;background:#17365d;color:#ffffff;font-size:18px;font-weight:700">Mobiyantra <span style="font-weight:400;color:#d8e5f5">Work Portal</span></td></tr>
<tr><td style="padding:30px 28px 12px"><span style="display:inline-block;padding:7px 12px;border-radius:20px;background:${tint};color:${color};font-size:13px;font-weight:700">${status}</span>
<h1 style="margin:16px 0 0;font-size:28px;line-height:1.25;color:#172b46">Leave request ${data.status}</h1></td></tr>
<tr><td style="padding:10px 28px 22px;font-size:15px;line-height:1.65"><p style="margin:0 0 10px">${escapeHtml(greeting)}</p><p style="margin:0;color:#526174">${escapeHtml(message)}</p></td></tr>
<tr><td style="padding:0 28px 24px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e0e7ee;border-radius:8px">
${row("Leave type", type)}${row("From", formatDate(data.startDate))}${row("To", formatDate(data.endDate))}${row("Duration", duration)}${row("Decision", decidedAt)}</table></td></tr>
${data.remark ? `<tr><td style="padding:0 28px 24px"><div style="padding:16px;background:#f5f7fa;border-left:3px solid #b8c7d9;font-size:14px;line-height:1.6"><strong>Admin remark</strong><div style="margin-top:6px;color:#526174">${escapeHtml(data.remark).replace(/\r?\n/g, "<br>")}</div></div></td></tr>` : ""}
<tr><td style="padding:0 28px 30px"><a href="${escapeHtml(data.portalUrl)}" style="display:inline-block;padding:13px 22px;border-radius:6px;background:#17365d;color:#ffffff;text-decoration:none;font-size:14px;font-weight:700">Open work portal</a></td></tr>
<tr><td style="padding:20px 28px;background:#f8fafc;border-top:1px solid #e8edf2;font-size:12px;line-height:1.7;color:#66768a">This is an automated update from Mobiyantra Work Portal.<br>For questions, contact your HR team.</td></tr>
</table></td></tr></table></body></html>`;
  return { to: data.to, subject, text, html };
}
