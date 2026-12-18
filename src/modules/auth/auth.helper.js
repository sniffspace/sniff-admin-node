// Admin sign-in, the existing concept (owner decision 2026-10-24):
//   1. email + password, checked by Laravel /api/checkEmailPassword (as the old admin);
//   2. the account must be active, not deleted, and hold an ADMIN role;
//   3. when dtm_user.is_2fa_enable = '1', a 6-digit code is emailed (Laravel's
//      otp_verify / otp_sessions tables, 90-second expiry by default) and must be entered;
//   4. a session is issued.
// Every outcome answers { status, code, type, message, data } for the controller.
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const models = require("../../models");
const laravel = require("../../services/laravel.service");
const mail = require("../../services/mail.service");
const session = require("./auth.session");
const identityAccess = require("../../services/identity-access.service");
const authApp = require("../../services/auth-app.service");
const log = require("../../helpers/log.helper");
const { siteNow } = require("../../helpers/clock.helper");
const { positiveInt } = require("../../config/env");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const MSG = {
  wrongCredentials: "The email or password is not correct.",
  unavailable: "Sign-in is not available right now. Please try again in a few minutes.",
  notAdmin: "This account cannot sign in to the admin panel.",
  inactive: "This admin account has been deactivated. Ask an administrator.",
  unverified: "This admin account's email address has not been verified. Ask an administrator.",
  lockedOut: "Too many unsuccessful attempts. Please wait 15 minutes and try again.",
  codeSent: "We have sent a 6-digit code to your email.",
  codeNotSent: "We could not send your sign-in code. Please try again.",
  challengeExpired: "Your sign-in has expired. Please start again.",
  codeExpired: "This code has expired. Request a new code.",
  codeWrong: (left) => `That code is not correct. ${left} ${left === 1 ? "try" : "tries"} left.`,
  codeLocked: "Too many wrong codes. Please sign in again.",
  codeUsed: "This code has already been used. Please sign in again.",
  resendWait: (s) => `Please wait ${s} seconds before asking for a new code.`,
  resendLimit: "You have asked for too many codes. Please sign in again.",
  signedIn: "Signed in successfully.",
  signInElsewhere: "Please sign in through the SniffSpace sign-in page.",
  authAppOff: "Signing in through the SniffSpace sign-in page is not set up.",
  linkInvalid: "This sign-in link is not valid. Please sign in again.",
  linkUsed: "This sign-in link has already been used. Please sign in again.",
};

/* What the dtm_login_logs summary says for each way of signing in. */
const LOGIN_SUMMARY = {
  password: "Signed in to the admin panel with password",
  password_email_otp: "Signed in to the admin panel with password and email code",
  auth_app: "Signed in to the admin panel through the SniffSpace sign-in page",
};

/* The key the sign-in page writes into dtm_user_auth.2fa_key: Str::uuid(). Our own keys
   ("node-admin:...") and anything else never pass. */
const SIGN_IN_PAGE_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const otpExpirySeconds = () => positiveInt(process.env.ADMIN_OTP_EXPIRE_SECONDS, 90);
const otpMaxAttempts = () => positiveInt(process.env.ADMIN_OTP_MAX_ATTEMPTS, 5);
const RESEND_COOLDOWN_SECONDS = 30;
const MAX_RESENDS = 3;
const CHALLENGE_TTL_SECONDS = 10 * 60;

/* ---------- lock-out: repeated wrong passwords for one address ---------- */
const LOCK_WINDOW_MS = 15 * 60 * 1000;
const LOCK_AFTER = 5;
const failures = new Map(); // sha256(email) -> [timestamps]
const emailKey = (email) => crypto.createHash("sha256").update(String(email).toLowerCase()).digest("hex");
const recentFailures = (key, now = Date.now()) => (failures.get(key) || []).filter((t) => now - t < LOCK_WINDOW_MS);
const isLockedOut = (email) => recentFailures(emailKey(email)).length >= LOCK_AFTER;
const noteFailure = (email) => {
  const key = emailKey(email);
  const list = recentFailures(key);
  list.push(Date.now());
  failures.set(key, list);
};
const clearFailures = (email) => failures.delete(emailKey(email));
const resetLockouts = () => failures.clear();

/** "pdas@gmail.com" -> "pd**@g****.com" - for the "code sent to" line. */
const maskEmail = (email) => {
  const [local = "", domain = ""] = String(email).split("@");
  const [host = "", ...rest] = domain.split(".");
  const keep = (s, n) => s.slice(0, n) + "*".repeat(Math.max(0, s.length - n));
  return `${keep(local, Math.min(2, local.length))}@${keep(host, 1)}${rest.length ? "." + rest.join(".") : ""}`;
};

const secret = () => String(process.env.ADMIN_SESSION_SECRET || "");
const signChallenge = (claims) =>
  jwt.sign({ ...claims, purpose: "admin-otp" }, secret(), { algorithm: "HS256", expiresIn: CHALLENGE_TTL_SECONDS, issuer: "sniff-admin-node" });
const readChallenge = (token) => {
  try {
    const claims = jwt.verify(token, secret(), { algorithms: ["HS256"], issuer: "sniff-admin-node" });
    return claims.purpose === "admin-otp" ? claims : null;
  } catch {
    return null;
  }
};

const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, "0");

const appendOtpLog = async (sessionRow, line) => {
  let lines = [];
  try {
    lines = JSON.parse(sessionRow.logs || "[]");
    if (!Array.isArray(lines)) lines = [];
  } catch {
    lines = [];
  }
  lines.push(line);
  return JSON.stringify(lines);
};

/** Creates an otp_verify row (and the otp_sessions row on the first code) and emails it. */
/** `resend` true only for a code the person asked for again: it leaves through the second SMTP account. */
const createAndSendCode = async ({ user, realEmail, otpSessionId, resend = false }) => {
  const code = newCode();
  const expiresAtMs = Date.now() + otpExpirySeconds() * 1000;
  const expiresWall = siteNow(new Date(expiresAtMs));

  let sessionId = otpSessionId;
  if (!sessionId) {
    const created = await models.OtpSession.create({
      email: realEmail.slice(0, 50),
      attempt: "0",
      expired_at: expiresWall,
      logs: JSON.stringify(["Admin panel sign-in code created"]),
      status: 0,
    });
    sessionId = created.id;
  }
  const row = await models.OtpVerify.create({
    email: realEmail.slice(0, 50),
    user_id: user.id,
    otp: code,
    expired_at: expiresWall,
    session_id: sessionId,
  });

  const sent = await mail.sendAdminSignInCode({ to: realEmail, code, userId: user.id, expiresInSeconds: otpExpirySeconds(), resend });
  return { otpId: row.id, otpSessionId: sessionId, expiresAtMs, sent };
};

const finishSignIn = async ({ user, role, permissions, realEmail, realLastname, timezone, method, req }) => {
  const issued = await session.issueSession({ user, role, permissions, realEmail, realLastname, timezone });
  // Best effort: a log row or the last-login stamp must never undo a sign-in.
  try {
    /* dtm_user holds Sydney wall-clock times (PHP date()); a UTC Date here would read 10-11 hours early. */
    await models.User.update({ last_login_time: siteNow() }, { where: { id: user.id } });
  } catch {
    console.error("[auth] Last sign-in time could not be updated.");
  }
  await log.writeActivity({
    user,
    logType: "Login success",
    description: `${user.email || "Admin"} successfully logged In to the admin panel <br>${req.ip || ""}`,
    device: "admin",
  });
  await log.writeLogin({
    userId: user.id,
    action: "login",
    method,
    summary: LOGIN_SUMMARY[method] || LOGIN_SUMMARY.password,
    ip: req.ip,
    userAgent: req.headers["user-agent"],
    metadata: { panel: "admin", session: issued.authId },
  });
  return ok(MSG.signedIn, "signed_in", { status: "signed_in", token: issued.token, user: issued.user });
};

/* ================= the three steps ================= */

const signIn = async ({ email, password, timezone }, req) => {
  if (isLockedOut(email)) return fail(429, "rate_limit", MSG.lockedOut);

  const checked = await laravel.checkEmailPassword(email, password);
  if (checked.result === "unavailable") {
    console.error("[auth] Password check unavailable.");
    return fail(503, "service_unavailable", MSG.unavailable);
  }
  if (checked.result === "invalid") {
    noteFailure(email);
    return fail(401, "invalid_credentials", MSG.wrongCredentials);
  }

  const eligible = await session.signInEligibility(checked.user.id);
  if (!eligible.ok) {
    // The password was right, so saying why is not an account-discovery leak.
    if (eligible.reason === "not_admin" || eligible.reason === "no_user") return fail(403, "not_admin", MSG.notAdmin);
    if (eligible.reason === "unverified") return fail(403, "account_blocked", MSG.unverified);
    return fail(403, "account_blocked", MSG.inactive);
  }
  clearFailures(email);

  const { user, role, permissions } = eligible;
  const realEmail = checked.user.email || email;

  if (String(user.is_2fa_enable) !== "1") {
    return finishSignIn({ user, role, permissions, realEmail, realLastname: checked.user.lastname, timezone, method: "password", req });
  }

  const created = await createAndSendCode({ user, realEmail });
  if (!created.sent.sent && !created.sent.blocked) {
    console.error("[auth] Sign-in code delivery failed.");
    return fail(502, "send_failed", MSG.codeNotSent);
  }
  const challengeId = signChallenge({
    sub: String(user.id),
    otp: created.otpId,
    os: created.otpSessionId,
    oexp: created.expiresAtMs,
    sentAt: Date.now(),
    resends: 0,
    tz: timezone || "",
    ln: checked.user.lastname || "",
    em: realEmail,
  });
  return ok(MSG.codeSent, "code_required", {
    status: "code_required",
    challenge_id: challengeId,
    masked_email: maskEmail(realEmail),
    expires_in_seconds: otpExpirySeconds(),
    resend_after_seconds: RESEND_COOLDOWN_SECONDS,
  });
};

/**
 * Checks that the signed challenge still owns an open code and attempt counter.
 *
 * @param {object} claims Verified challenge claims.
 * @returns {Promise<object>} The two bound records or an error response.
 */
const pendingChallenge = async (claims) => {
  const otpRow = await models.OtpVerify.findByPk(claims.otp);
  if (!otpRow || String(otpRow.user_id) !== claims.sub || String(otpRow.session_id) !== String(claims.os)) {
    return fail(401, "challenge_expired", MSG.challengeExpired);
  }
  const otpSession = await models.OtpSession.findByPk(otpRow.session_id);
  if (!otpSession) return fail(401, "challenge_expired", MSG.challengeExpired);
  if (otpRow.last_otp_verified || Number(otpSession.status) !== 0) return fail(401, "code_used", MSG.codeUsed);
  if (Number(otpSession.attempt) >= otpMaxAttempts()) return fail(429, "code_locked", MSG.codeLocked);
  return { otpRow, otpSession };
};

/**
 * Serialises simultaneous attempts against one counter, including across workers.
 *
 * @param {object} current Current audit row.
 * @param {boolean} matches Whether the submitted code matches the active challenge.
 * @returns {Promise<object|null>} A rejection or null for the only successful claim.
 */
const recordAttempt = async (current, matches) => {
  const limit = otpMaxAttempts();
  let row = current;
  for (let retries = 0; retries < limit; retries += 1) {
    if (!row || Number(row.status) !== 0) return fail(401, "code_used", MSG.codeUsed);
    const attempts = Number(row.attempt);
    if (!Number.isSafeInteger(attempts) || attempts < 0 || attempts >= limit) break;
    const next = attempts + 1;
    const changes = matches
      ? { status: 1, logs: await appendOtpLog(row, "Code verified - admin panel sign-in") }
      : { attempt: String(next), logs: await appendOtpLog(row, `Wrong code entered (attempt ${next})`) };
    const [updated] = await models.OtpSession.update(changes, { where: { id: row.id, status: 0, attempt: row.attempt } });
    if (updated === 1) {
      if (matches) return null;
      if (next >= limit) break;
      return fail(400, "code_wrong", MSG.codeWrong(limit - next), { tries_left: limit - next });
    }
    row = await models.OtpSession.findByPk(row.id);
  }
  return fail(429, "code_locked", MSG.codeLocked);
};

const verifyCode = async ({ challenge_id: challengeId, code }, req) => {
  const claims = readChallenge(challengeId);
  if (!claims) return fail(401, "challenge_expired", MSG.challengeExpired);

  const pending = await pendingChallenge(claims);
  if (!pending.otpRow) return pending;
  const { otpRow, otpSession } = pending;
  if (!Number.isFinite(claims.oexp) || Date.now() >= claims.oexp) return fail(400, "code_expired", MSG.codeExpired);

  const given = Buffer.from(String(code));
  const expected = Buffer.from(String(otpRow.otp));
  const matches = given.length === expected.length && crypto.timingSafeEqual(given, expected);
  if (!matches) return recordAttempt(otpSession, false);

  // Resends and verification compete for the same slot without copying the code into history.
  const [claimed] = await models.OtpVerify.update({ last_otp_verified: "verified" }, { where: { id: otpRow.id, last_otp_verified: null } });
  if (claimed !== 1) return fail(401, "code_used", MSG.codeUsed);
  const rejection = await recordAttempt(otpSession, true);
  if (rejection) return rejection;

  const eligible = await session.signInEligibility(Number(claims.sub));
  if (!eligible.ok) {
    if (eligible.reason === "unverified") return fail(403, "account_blocked", MSG.unverified);
    return fail(403, eligible.reason === "not_admin" ? "not_admin" : "account_blocked", eligible.reason === "not_admin" ? MSG.notAdmin : MSG.inactive);
  }

  return finishSignIn({
    user: eligible.user,
    role: eligible.role,
    permissions: eligible.permissions,
    realEmail: claims.em,
    realLastname: claims.ln,
    timezone: claims.tz,
    method: "password_email_otp",
    req,
  });
};

const resendCode = async ({ challenge_id: challengeId }) => {
  const claims = readChallenge(challengeId);
  if (!claims) return fail(401, "challenge_expired", MSG.challengeExpired);
  const waited = Math.floor((Date.now() - Number(claims.sentAt)) / 1000);
  if (waited < RESEND_COOLDOWN_SECONDS) return fail(429, "resend_wait", MSG.resendWait(RESEND_COOLDOWN_SECONDS - waited), { resend_after_seconds: RESEND_COOLDOWN_SECONDS - waited });
  if (Number(claims.resends) >= MAX_RESENDS) return fail(429, "resend_limit", MSG.resendLimit);

  const pending = await pendingChallenge(claims);
  if (!pending.otpRow) return pending;
  const eligible = await session.signInEligibility(Number(claims.sub));
  if (!eligible.ok) return fail(401, "challenge_expired", MSG.challengeExpired);
  const id = pending.otpRow.id;
  const [retired] = await models.OtpVerify.update({ last_otp_verified: "replaced" }, { where: { id, last_otp_verified: null } });
  if (retired !== 1) return fail(401, "code_used", MSG.codeUsed);

  let created;
  try {
    created = await createAndSendCode({ user: eligible.user, realEmail: claims.em, otpSessionId: claims.os, resend: true });
  } catch {
    console.error("[auth] Sign-in code replacement failed.");
  }
  if (!created?.sent?.sent && !created?.sent?.blocked) {
    // No replacement token was issued. The previous challenge retains its original expiry.
    await models.OtpVerify.update({ last_otp_verified: null }, { where: { id, last_otp_verified: "replaced" } });
    return fail(502, "send_failed", MSG.codeNotSent);
  }

  const next = signChallenge({
    sub: claims.sub,
    otp: created.otpId,
    os: created.otpSessionId,
    oexp: created.expiresAtMs,
    sentAt: Date.now(),
    resends: Number(claims.resends) + 1,
    tz: claims.tz,
    ln: claims.ln,
    em: claims.em,
  });
  return ok(MSG.codeSent, "code_required", {
    status: "code_required",
    challenge_id: next,
    masked_email: maskEmail(claims.em),
    expires_in_seconds: otpExpirySeconds(),
    resend_after_seconds: RESEND_COOLDOWN_SECONDS,
  });
};

const signOut = async (req) => {
  /* CHANGE-2820 - signing out also ends the right to see real customer details. */
  identityAccess.revoke(req.adminAuthId);
  try {
    await session.endSession(req.adminAuthId);
  } catch {
    console.error("[auth] Session could not be closed.");
  }
  await log.writeLogin({
    userId: req.admin.id,
    action: "logout",
    method: "admin_panel",
    summary: "Signed out of the admin panel",
    ip: req.ip,
    userAgent: req.headers["user-agent"],
    metadata: { panel: "admin", session: req.adminAuthId },
  });
  return ok("You have been signed out.", "signed_out", null);
};

/* ================= the SniffSpace sign-in page (myAdmin's way) ================= */

/**
 * Back from the sign-in page with chkkey + token - myAdmin's validate_2fector_admin / check2fa_admin:
 * the dtm_user_auth row the page wrote, the encryption service's token for that row's user, then
 * the same people rule as the password sign-in. The link is used once: the page's row is closed
 * at once, which also wipes the encrypted email and password the page keeps in it (myAdmin only
 * wipes them at sign-out). The admin then gets a session of our own, as with the password sign-in.
 */
const signInWithAuthApp = async ({ chkkey, token, timezone }, req) => {
  if (!authApp.enabled()) return fail(404, "not_found", MSG.authAppOff);

  const signInKey = authApp.decrypt(chkkey);
  if (!signInKey || !SIGN_IN_PAGE_KEY.test(signInKey)) return fail(401, "link_invalid", MSG.linkInvalid);

  const row = await models.UserAuth.findOne({ where: { twofa_key: signInKey } });
  if (!row) return fail(401, "link_invalid", MSG.linkInvalid);
  /* A link works once: only the request that closes the row goes on (a closed row changes 0 rows). */
  const [claimed] = await models.UserAuth.update(
    { islogout: 1, username: "", password: "", logout_time: siteNow() },
    { where: { id: row.id, islogout: 0 } },
  );
  if (claimed !== 1) return fail(401, "link_used", MSG.linkUsed);

  const userId = Number(row.user_id);
  const checked = await laravel.checkUserAuth(userId, token);
  if (checked.result === "unavailable") {
    console.error("[auth] Identity token check unavailable.");
    return fail(503, "service_unavailable", MSG.unavailable);
  }
  if (checked.result !== "valid" || checked.user.id !== userId) return fail(401, "link_invalid", MSG.linkInvalid);

  const eligible = await session.signInEligibility(userId);
  if (!eligible.ok) {
    if (eligible.reason === "not_admin" || eligible.reason === "no_user") return fail(403, "not_admin", MSG.notAdmin);
    if (eligible.reason === "unverified") return fail(403, "account_blocked", MSG.unverified);
    return fail(403, "account_blocked", MSG.inactive);
  }

  return finishSignIn({
    user: eligible.user,
    role: eligible.role,
    permissions: eligible.permissions,
    realEmail: checked.user.email,
    realLastname: checked.user.lastname,
    timezone,
    method: "auth_app",
    req,
  });
};

module.exports = { signIn, verifyCode, resendCode, signOut, signInWithAuthApp, maskEmail, MSG, resetLockouts, isLockedOut };
