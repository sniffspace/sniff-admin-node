// Emails the admin sends. One function per message so each one's wording is
// reviewed in one place; all of them go through the send guard first.
const guard = require("./send-guard.service");
const laravel = require("./laravel.service");

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/* One layout for both codes: `title` names the email, `intro` says what the code is for. */
const codeEmailHtml = (code, minutesValid, { title, intro }) => `<!doctype html>
<html lang="en-AU"><body style="margin:0;padding:24px;background:#f7f9f3;font-family:Poppins,Segoe UI,Arial,sans-serif;color:#070707">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #d9ddd8;border-radius:14px">
<tr><td style="padding:28px 28px 8px"><h1 style="margin:0;font-size:20px;color:#101828">${escapeHtml(title)}</h1></td></tr>
<tr><td style="padding:8px 28px 0;font-size:14px;line-height:22px;color:#363735">${escapeHtml(intro)}</td></tr>
<tr><td style="padding:20px 28px"><div style="font-size:32px;letter-spacing:8px;font-weight:700;color:#3d6b22;text-align:center;background:#f7fbf1;border-radius:12px;padding:14px 0">${escapeHtml(code)}</div></td></tr>
<tr><td style="padding:0 28px 28px;font-size:13px;line-height:20px;color:#575855">The code works once and expires in ${escapeHtml(minutesValid)}. If you did not try to sign in, ignore this email and tell an administrator.</td></tr>
</table></body></html>`;

/* The sign-in email, unchanged in wording. */
const otpEmailHtml = (code, minutesValid) =>
  codeEmailHtml(code, minutesValid, {
    title: "Your SniffSpace Admin sign-in code",
    intro: "Use this code to finish signing in to the admin panel.",
  });

/* CHANGE-2820 - the code that unlocks a customer's real contact details. */
const identityAccessEmailHtml = (code, minutesValid) =>
  codeEmailHtml(code, minutesValid, {
    title: "Your SniffSpace Admin access code",
    intro: "Use this code to see a customer's real contact details in the admin panel.",
  });

const describeDuration = (seconds) => {
  if (seconds < 120) return `${seconds} seconds`;
  return `${Math.round(seconds / 60)} minutes`;
};

/**
 * @returns {Promise<{sent: boolean, blocked?: boolean, reason?: string}>}
 */
const sendAdminSignInCode = async ({ to, code, userId, expiresInSeconds, resend = false }) => {
  if (guard.isBlocked()) {
    // Nothing leaves the process. On a developer's machine the code is printed
    // so sign-in can still be tested; never in production or in a test run.
    if (process.env.NODE_ENV === "development") {
      console.warn(`[send blocked] admin sign-in code for user ${userId}: ${code}`);
    } else {
      console.warn(`[send blocked] admin sign-in code for user ${userId} was not emailed (SNIFFSPACE_BLOCK_ALL_SENDS)`);
    }
    return { sent: false, blocked: true };
  }
  return laravel.sendEmail({
    to,
    subject: "Your SniffSpace Admin sign-in code",
    html: otpEmailHtml(code, describeDuration(expiresInSeconds)),
    /* CHANGE-2820 - a second code leaves through the second SMTP account, as the app does. */
    resend,
  });
};

/**
 * CHANGE-2820 - the access code an admin enters before a customer's real email,
 * mobile, surname or bank details are shown. It goes to the ADMIN's own address
 * (the old admin did the same), never to the customer.
 * @returns {Promise<{sent: boolean, blocked?: boolean, reason?: string}>}
 */
const sendAdminIdentityAccessCode = async ({ to, code, userId, expiresInSeconds, resend = false }) => {
  if (guard.isBlocked()) {
    if (process.env.NODE_ENV === "development") {
      console.warn(`[send blocked] admin access code for user ${userId}: ${code}`);
    } else {
      console.warn(`[send blocked] admin access code for user ${userId} was not emailed (SNIFFSPACE_BLOCK_ALL_SENDS)`);
    }
    return { sent: false, blocked: true };
  }
  return laravel.sendEmail({
    to,
    subject: "Your SniffSpace Admin access code",
    html: identityAccessEmailHtml(code, describeDuration(expiresInSeconds)),
    resend,
  });
};

module.exports = { sendAdminSignInCode, sendAdminIdentityAccessCode, otpEmailHtml, identityAccessEmailHtml, codeEmailHtml, describeDuration };
