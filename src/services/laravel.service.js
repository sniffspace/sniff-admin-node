// The Laravel encryption service, used exactly as the old admin sign-in uses it.
// Laravel itself is never changed (owner rule); this only calls its existing
// routes. Every address and timeout comes from .env.
//
// Laravel's routes take form posts (application/x-www-form-urlencoded) and
// answer JSON with `status` "1"/"0" (sometimes a number). Any other outcome -
// no address configured, a timeout, no network, an unreadable body - comes back
// as { ok: false, reason } and never throws, so a caller always decides.

const timeoutMs = () => {
  const n = Number(process.env.LARAVEL_TIMEOUT_MS);
  return Number.isInteger(n) && n >= 1000 ? n : 20000;
};

const baseUrl = () => String(process.env.LARAVEL_BASE_URL || "").trim().replace(/\/+$/, "");

const client = {
  /**
   * @returns {Promise<{ok: true, httpStatus: number, body: any} | {ok: false, reason: string, httpStatus?: number, body?: any}>}
   */
  async postForm(path, fields) {
    const base = baseUrl();
    if (!base) return { ok: false, reason: "not_configured" };

    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(fields)) body.set(key, value === undefined || value === null ? "" : String(value));

    let response;
    try {
      response = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body,
        signal: AbortSignal.timeout(timeoutMs()),
      });
    } catch (error) {
      const timedOut = error && (error.name === "TimeoutError" || error.name === "AbortError");
      return { ok: false, reason: timedOut ? "timeout" : "network" };
    }

    let parsed;
    try {
      parsed = await response.json();
    } catch {
      return { ok: false, reason: "unreadable", httpStatus: response.status };
    }
    // Laravel answers some failures (an exception, an SMTP error) with HTTP 500 + JSON;
    // the body is still returned so the caller can read Laravel's own message.
    return { ok: true, httpStatus: response.status, body: parsed };
  },
};

const isSuccess = (body) => body !== null && typeof body === "object" && String(body.status) === "1";

/**
 * POST /api/checkEmailPassword - the old admin's password check.
 * Laravel looks the address up among its encrypted records, compares the
 * password and, on success, answers the user's REAL id and details.
 * @returns {Promise<{result: "valid", user: {id: number, email: string, lastname: string}} | {result: "invalid"} | {result: "unavailable", reason: string}>}
 */
const checkEmailPassword = async (email, password) => {
  const answer = await client.postForm("/api/checkEmailPassword", { loginEmail: email, loginPass: password });
  if (!answer.ok) return { result: "unavailable", reason: answer.reason };
  if (answer.httpStatus >= 500) return { result: "unavailable", reason: "laravel_error" };
  if (!isSuccess(answer.body)) return { result: "invalid" };
  const first = Array.isArray(answer.body.userData) ? answer.body.userData[0] : null;
  const id = Number(first && first.id);
  if (!Number.isInteger(id) || id <= 0) return { result: "unavailable", reason: "no_user_id" };
  return {
    result: "valid",
    user: { id, email: String(first.email || ""), lastname: String(first.lastname || "") },
  };
};

/**
 * POST /api/checkUserAuthApi - myAdmin's checkUserAuth() (helper/system_helper.php): is this the
 * token the encryption service issued to this user at sign-in, and who is it? Laravel answers
 * {status:'1', data:{id, email, lastname, ...}} (and gives the token another 30 days), 401
 * {status:'0', result:'invalid'|'expired'}, or 500 on an exception.
 * @returns {Promise<{result: "valid", user: {id: number, email: string, lastname: string}} | {result: "invalid"} | {result: "unavailable", reason: string}>}
 */
const checkUserAuth = async (userId, token) => {
  const answer = await client.postForm("/api/checkUserAuthApi", { userid: String(userId), token });
  if (!answer.ok) return { result: "unavailable", reason: answer.reason };
  if (answer.httpStatus >= 500) return { result: "unavailable", reason: "laravel_error" };
  if (!isSuccess(answer.body) || !answer.body.data || typeof answer.body.data !== "object") return { result: "invalid" };
  const id = Number(answer.body.data.id);
  if (!Number.isInteger(id) || id <= 0) return { result: "invalid" };
  return { result: "valid", user: { id, email: String(answer.body.data.email || ""), lastname: String(answer.body.data.lastname || "") } };
};

/* ---------------- myAdmin's access code (helper/system_helper.php) ----------------
   The admin's code lives in Laravel: getUserData without a valid token makes LARAVEL email
   the admin a 6-digit code (90 s); checkAccessCode turns it into a token (already
   encrypted - passed back as it is, no key needed here) that stays valid 30 minutes after
   its last use. Node cannot stop that email once Laravel is asked, so the two calls that can
   make Laravel send one (getUserData, reSendProfileAccess) are not made at all while the
   kill-switch is on - here, so no caller can forget it (owner rule: admins are real
   recipients too). Checking a code sends nothing and always runs. */

const guard = require("./send-guard.service");
const text = (v) => (v === undefined || v === null ? "" : String(v));
const unavailable = (answer) => (answer.ok ? { result: "unavailable", reason: "laravel_error" } : { result: "unavailable", reason: answer.reason });

/**
 * POST /api/getUserData - one person's real details (or, with bankId, one bank account),
 * for the admin `adminId` whose code token is `token`. customerId 0 = the admin's own record.
 * @returns {Promise<{result: "verified", data: object} | {result: "code_sent", otpId: string} | {result: "code_not_sent", message: string} | {result: "not_found"} | {result: "blocked"} | {result: "unavailable", reason: string}>}
 */
const getUserData = async ({ adminId, customerId = 0, token = "", bankId = null }) => {
  /* A token Laravel no longer accepts makes it email the admin a new code. */
  if (guard.isBlocked()) return { result: "blocked" };
  const answer = await client.postForm("/api/getUserData", {
    userid: text(adminId),
    sendcode: "0",
    token: text(token),
    otheruserid: text(customerId || 0),
    isBankAccess: bankId ? "1" : "0",
    bankId: bankId ? text(bankId) : "0",
  });
  if (!answer.ok || answer.httpStatus >= 500) return unavailable(answer);
  const body = answer.body || {};
  if (String(body.status) === "1" && String(body.verified) === "1" && body.data && typeof body.data === "object") {
    const { id: _id, ...data } = body.data;
    return { result: "verified", data };
  }
  if (String(body.status) === "1" && String(body.verified) === "0" && text(body.otpId)) return { result: "code_sent", otpId: text(body.otpId) };
  if (/not found/i.test(text(body.message))) return { result: "not_found" };
  if (String(body.status) === "0") return { result: "code_not_sent", message: text(body.message) };
  return { result: "unavailable", reason: "unexpected_answer" };
};

/**
 * POST /api/checkAccessCode - the 6-digit code the admin typed.
 * @returns {Promise<{result: "verified", token: string} | {result: "expired"} | {result: "wrong"} | {result: "unavailable", reason: string}>}
 */
const checkAccessCode = async ({ adminId, code, otpId }) => {
  const answer = await client.postForm("/api/checkAccessCode", {
    userid: text(adminId),
    code: text(code),
    otpid: text(otpId),
    otheruserid: "0",
    isBankAccess: "0",
    bankId: "0",
  });
  if (!answer.ok || answer.httpStatus >= 500) return unavailable(answer);
  const body = answer.body || {};
  if (String(body.code) === "1" && body.result === "success") return text(body.token) ? { result: "verified", token: text(body.token) } : { result: "unavailable", reason: "no_token" };
  if (String(body.code) === "2") return { result: "expired" };
  if (String(body.code) === "0") return { result: "wrong" };
  return { result: "unavailable", reason: "unexpected_answer" };
};

/**
 * POST /api/reSendProfileAccess - a new code while the last one is still valid (90 s).
 * @returns {Promise<{result: "sent", otpId: string} | {result: "expired"} | {result: "not_sent", message: string} | {result: "blocked"} | {result: "unavailable", reason: string}>}
 */
const resendAccessCode = async ({ adminId, otpId }) => {
  if (guard.isBlocked()) return { result: "blocked" };
  const answer = await client.postForm("/api/reSendProfileAccess", { userid: text(adminId), accessotpId: text(otpId) });
  if (!answer.ok || answer.httpStatus >= 500) return unavailable(answer);
  const body = answer.body || {};
  if (String(body.status) === "1" && text(body.otpId)) return { result: "sent", otpId: text(body.otpId) };
  if (String(body.status) === "3" || body.message === "expire") return { result: "expired" };
  return { result: "not_sent", message: text(body.message) };
};

/**
 * POST /api/updateUserProfile - an admin's edit of a customer (or of their own profile). Laravel
 * writes mobile, first name, surname AND gender every time (an empty one is stored empty), so the
 * caller sends all four: the edited ones and the current values of the rest. A non-empty password
 * is stored too (Laravel keeps it as AES(sha256(password)), what its sign-in check compares); an
 * empty one leaves the stored password untouched.
 * @returns {Promise<{result: "saved"} | {result: "access_expired"} | {result: "refused", message: string} | {result: "unavailable", reason: string}>}
 */
const updateUserProfile = async ({ adminId, token, customerId, firstname, lastname, mobile, gender, password = "" }) => {
  const answer = await client.postForm("/api/updateUserProfile", {
    userid: text(customerId),
    adminuserid: text(adminId),
    token: text(token),
    firstname: text(firstname),
    lastname: text(lastname),
    mobile: text(mobile),
    gender: text(gender),
    password: text(password),
  });
  if (!answer.ok || answer.httpStatus >= 500) return unavailable(answer);
  const body = answer.body || {};
  if (isSuccess(body)) return { result: "saved" };
  if (body.result === "token") return { result: "access_expired" };
  return { result: "refused", message: text(body.message) };
};

/**
 * POST /api/searchuser - the old admin's customer search (helper/system_helper.php getCustomerFilter).
 * Laravel encrypts the text and compares it with the stored (encrypted) lastname,
 * email and mobile, so it finds a person only by the WHOLE value - a full email
 * address, a full mobile number or a full surname - never by part of one.
 * @returns {Promise<{ok: true, ids: number[]} | {ok: false, reason: string}>}
 */
const searchUsers = async (text) => {
  const answer = await client.postForm("/api/searchuser", { searchtext: text });
  if (!answer.ok) return { ok: false, reason: answer.reason };
  if (!isSuccess(answer.body)) return { ok: false, reason: "laravel_refused" };
  const ids = String(answer.body.users || "")
    .split(",")
    .map((v) => Number(v.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return { ok: true, ids: [...new Set(ids)].slice(0, 1000) };
};

/**
 * Finds an email or surname fragment using the encryption service's read-only search.
 *
 * @param {string} fragment - A literal part of the email or surname.
 * @returns {Promise<object>} Matching numeric IDs or an availability error.
 */
const searchUserFragments = async (fragment) => {
  const value = fragment.trim().toLowerCase();
  if (value.length < 2 || !/[\p{L}\p{N}]/u.test(value)) return { ok: true, ids: [] };
  const answer = await client.postForm("/api/searchguesthost", { searchtext: value, userids: "" });
  if (!answer.ok) return { ok: false, reason: answer.reason };
  if (!isSuccess(answer.body) || !Array.isArray(answer.body.users)) return { ok: false, reason: "laravel_refused" };
  const matches = answer.body.users.map(user => Number(user?.userid)).filter(id => Number.isSafeInteger(id) && id > 0);
  return { ok: true, ids: [...new Set(matches)] };
};

/**
 * POST /api/updateuserstatus - mirrors a status column into Laravel's own copy of
 * the user, exactly as the app does on delete (`fields[is_deleted]`).
 * Best effort by the caller: Laravel not answering never undoes the local change.
 */
const updateUserStatus = async (userId, fields) => {
  const payload = { userid: String(userId) };
  for (const [key, value] of Object.entries(fields)) payload[`fields[${key}]`] = String(value);
  const answer = await client.postForm("/api/updateuserstatus", payload);
  if (!answer.ok) return { ok: false, reason: answer.reason };
  return isSuccess(answer.body) ? { ok: true } : { ok: false, reason: "laravel_refused" };
};

/* The app's own rule (sniff-node mailSender.helper): one bare address, no display
   name, no list. Anything else keeps the normal sender. */
const BARE_ADDRESS = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;
const TOMBSTONE_ADDRESS = /^deleted-user-\d+@sniffspace\.invalid$/i;

/**
 * CHANGE-2820 - a RESEND leaves through Laravel's second SMTP account
 * (mail.mailers.resend_smtp), exactly as the app does it (CHANGE-2485/BUG-2518):
 * Node sends `resend=1` and, when the second account has its own sender on file,
 * that sender too. Same setting names as the app, so one .env line serves both:
 * MAIL_RESEND_FROM / MAIL_RESEND_FROM_NAME. Laravel falls back to the default
 * account by itself when the second one is not configured.
 */
const resendSenderFields = (resend) => {
  if (resend !== true) return {};
  const address = String(process.env.MAIL_RESEND_FROM || "").trim();
  /* A masked value is a placeholder, never a sender (the app's own
     isDeliverableAddress rule); a deleted account's tombstone is not one either. */
  if (!BARE_ADDRESS.test(address) || address.includes("*") || TOMBSTONE_ADDRESS.test(address)) return {};
  return {
    resend_from: address,
    resend_from_name: String(process.env.MAIL_RESEND_FROM_NAME || process.env.MAIL_FROM_NAME || "SniffSpace").trim(),
  };
};

/**
 * POST /api/sendEmail - the same door the app's emails go through.
 * The caller must have asked the send guard first.
 * @param {{to?: string|string[], userId?: number, subject: string, html: string, resend?: boolean}} message
 *   `userId`: Laravel looks that person's real address up itself (no address leaves Node).
 *   `resend: true` for a code the person has asked for a second time.
 */
const sendEmail = async ({ to, userId, subject, html, resend = false }) => {
  const byUser = Number.isInteger(Number(userId)) && Number(userId) > 0;
  const answer = await client.postForm("/api/sendEmail", {
    /* One address, or a list (the admin copy goes to every address on the enquiry list in one email, as in the app). */
    to: byUser ? "[]" : JSON.stringify(Array.isArray(to) ? to : [to]),
    from: String(process.env.MAIL_FROM || "").trim(),
    from_name: String(process.env.MAIL_FROM_NAME || "SniffSpace").trim(),
    subject,
    fileData: html,
    cc: "[]",
    bcc: "[]",
    replyto: "",
    userid: byUser ? String(Number(userId)) : "",
    email: "",
    individual_email: "",
    /* Strict boolean, like the app: only a real resend reaches the second account. */
    resend: resend === true ? "1" : "",
    ...resendSenderFields(resend),
  });
  if (!answer.ok) return { sent: false, reason: answer.reason };
  if (!isSuccess(answer.body)) return { sent: false, reason: "laravel_refused" };
  return { sent: true };
};

module.exports = { client, checkEmailPassword, checkUserAuth, getUserData, checkAccessCode, resendAccessCode, updateUserProfile, searchUsers, searchUserFragments, updateUserStatus, sendEmail, resendSenderFields };
