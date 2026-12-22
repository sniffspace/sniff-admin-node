// "Show real details": the access code an admin enters before a customer's real email,
// mobile, surname or bank details appear - myAdmin's own flow, through the same
// encryption-service calls (owner 2026-11-26: customer data "jesa old me"; this replaces
// CHANGE-2820's own codes, which rode this admin's sign-in OTP tables):
//
//   start   -> already open? say so and send nothing.
//              otherwise Laravel (getUserData with no token - myAdmin's admin_access_profile)
//              emails a 6-digit code to the ADMIN'S OWN address, never a customer's, valid
//              90 seconds; Node hands back a signed challenge holding Laravel's code id.
//   verify  -> Laravel's checkAccessCode turns the right code into a token; Node keeps it for
//              this session (identity-access.service) and real details come from Laravel
//              with it until it has gone unused for 29 minutes.
//   resend  -> Laravel's reSendProfileAccess (a new code while the last is still valid; once
//              that has expired, a fresh one as on start), with this admin's waiting time
//              and limit.
//
// Laravel sends the code email itself, so Node cannot stop it once asked: while the
// kill-switch is on, Node does not ask (laravel.service; owner rule - admins are real
// recipients too). Laravel does not count wrong codes; Node does, in this process.
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const laravel = require("../../services/laravel.service");
const log = require("../../helpers/log.helper");
const access = require("../../services/identity-access.service");
const { maskEmail } = require("../auth/auth.helper");
const { positiveInt } = require("../../config/env");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const MSG = {
  alreadyOpen: "You can already see real details.",
  hidden: "Real details are hidden.",
  codeSent: "We have sent a 6-digit code to your email.",
  codeNotSent: "We could not send your access code. Please try again.",
  noAddress: "Your admin account is not in the sign-in service, so a code cannot be sent. Ask an administrator.",
  storeDown: "The sign-in service is not available right now. Try again shortly.",
  sendsBlocked: "Sending is switched off on this server, so an access code cannot be emailed to you.",
  challengeExpired: "This request has expired. Please ask for a new code.",
  codeExpired: "This code has expired. Ask for a new one.",
  codeWrong: (left) => `That code is not correct. ${left} ${left === 1 ? "try" : "tries"} left.`,
  codeLocked: "Too many wrong codes. Please ask for a new code.",
  codeUsed: "This code has already been used. Please ask for a new one.",
  resendWait: (s) => `Please wait ${s} seconds before asking for a new code.`,
  resendLimit: "You have asked for too many codes. Please try again in a few minutes.",
  opened: (minutes) => `Real details are now shown for ${minutes} minutes.`,
  closed: "Real details are hidden again.",
};

/** Laravel's own code lifetime: now()->addSeconds(90). */
const CODE_SECONDS = 90;
/* The same try limit as the sign-in code, so one admin sees one behaviour. */
const otpMaxAttempts = () => positiveInt(process.env.ADMIN_OTP_MAX_ATTEMPTS, 5);
const RESEND_COOLDOWN_SECONDS = 30;
const MAX_RESENDS = 3;
const CHALLENGE_TTL_SECONDS = 10 * 60;

const secret = () => String(process.env.ADMIN_SESSION_SECRET || "");

/* The challenge carries Laravel's code id and the session it belongs to, signed, so another
   session cannot use it and it cannot be pointed at another code. `cid` names the request
   across resends. jwt.sign refuses a payload still carrying iat/exp, so fields are named. */
const writeChallenge = ({ sub, aid, cid, otp, oexp, sentAt, resends }) =>
  jwt.sign({ sub: String(sub), aid: String(aid), cid, otp: String(otp), oexp, sentAt, resends }, secret(), { algorithm: "HS256", expiresIn: `${CHALLENGE_TTL_SECONDS}s`, issuer: "sniff-admin-node" });
const readChallenge = (token, actor) => {
  try {
    const claims = jwt.verify(String(token || ""), secret(), { algorithms: ["HS256"], issuer: "sniff-admin-node" });
    return String(claims.sub) === String(actor.id) && String(claims.aid) === String(actor.authId) && claims.cid ? claims : null;
  } catch {
    return null;
  }
};

/* Per request (cid): wrong tries and whether its code has been used. In this process only. */
const tries = new Map();
const trackOf = (cid) => {
  const now = Date.now();
  for (const [k, t] of tries) if (t.until <= now) tries.delete(k);
  if (!tries.has(cid)) tries.set(cid, { wrong: 0, resends: 0, used: false, until: now + CHALLENGE_TTL_SECONDS * 1000 });
  return tries.get(cid);
};

/** Where the code went: the masked copy the main table holds (never the real address). */
const shownAddress = (user) => {
  const email = String((user && user.email) || "").trim();
  if (!email) return "your email address";
  return email.includes("*") ? email : maskEmail(email);
};

const openState = (authId) => ({ status: "open", revealed: true, expires_in_seconds: access.state(authId).expires_in_seconds, reveal_minutes: access.revealMinutes() });

const codeRequired = (actor, { cid, otpId, resends }) =>
  ok(MSG.codeSent, "identity_access_code_required", {
    status: "code_required",
    revealed: false,
    challenge_id: writeChallenge({ sub: actor.id, aid: actor.authId, cid, otp: otpId, oexp: Date.now() + CODE_SECONDS * 1000, sentAt: Date.now(), resends }),
    masked_email: shownAddress(actor.user),
    expires_in_seconds: CODE_SECONDS,
    resend_after_seconds: RESEND_COOLDOWN_SECONDS,
    sent: true,
  });

/** Why Laravel gave no code, in the admin's words. */
const noCode = (answer, actor) => {
  if (answer.result === "blocked") {
    console.warn(`[send blocked] admin ${actor.id}: an access code was not asked for (SNIFFSPACE_BLOCK_ALL_SENDS)`);
    return fail(503, "sends_blocked", MSG.sendsBlocked);
  }
  if (answer.result === "code_not_sent" || answer.result === "not_sent") return fail(502, "code_not_sent", MSG.codeNotSent);
  if (answer.result === "not_found") return fail(409, "no_address", MSG.noAddress);
  console.error(`[identity] no access code for admin ${actor.id}: ${answer.result}${answer.reason ? ` (${answer.reason})` : ""}`);
  return fail(503, "identity_unavailable", MSG.storeDown);
};

/** Laravel emails the admin a code: getUserData without a token. */
const askForCode = (actor) => laravel.getUserData({ adminId: actor.id, customerId: 0, token: "" });

/* ---------------- the doors ---------------- */

/** Where this session stands - the screen asks on load. Calls nobody. */
const current = async (actor) => {
  const state = access.state(actor.authId);
  return ok(state.revealed ? MSG.alreadyOpen : MSG.hidden, "identity_access", {
    status: state.revealed ? "open" : "closed",
    revealed: state.revealed,
    expires_in_seconds: state.expires_in_seconds,
    reveal_minutes: access.revealMinutes(),
  });
};

/** "Show real details" was clicked. Already open -> nothing is sent, as myAdmin behaves. */
const start = async (actor) => {
  if (access.isRevealed(actor.authId)) return ok(MSG.alreadyOpen, "identity_access", openState(actor.authId));
  if (!access.allowStart(actor.authId)) return fail(429, "code_request_limit", MSG.resendLimit);
  const asked = await askForCode(actor);
  if (asked.result !== "code_sent") return noCode(asked, actor);
  return codeRequired(actor, { cid: crypto.randomUUID(), otpId: asked.otpId, resends: 0 });
};

/** The code the admin typed. Right -> real details for the next 29 minutes of use. */
const verify = async ({ challenge_id: challengeId, code }, actor) => {
  const claims = readChallenge(challengeId, actor);
  if (!claims) return fail(401, "challenge_expired", MSG.challengeExpired);
  const track = trackOf(claims.cid);
  if (track.used) return fail(401, "code_used", MSG.codeUsed);
  if (track.wrong >= otpMaxAttempts()) return fail(429, "code_locked", MSG.codeLocked);
  if (Date.now() > Number(claims.oexp)) return fail(400, "code_expired", MSG.codeExpired);

  /* The try is counted before Laravel answers, so codes sent together cannot add tries;
     each answer says what was left after ITS try. */
  const mine = (track.wrong += 1);
  const checked = await laravel.checkAccessCode({ adminId: actor.id, code, otpId: claims.otp });
  if (checked.result === "wrong") {
    const left = otpMaxAttempts() - mine;
    if (left <= 0) return fail(429, "code_locked", MSG.codeLocked);
    return fail(400, "code_wrong", MSG.codeWrong(left), { tries_left: left });
  }
  track.wrong -= 1; // not a wrong guess
  if (checked.result === "expired") return fail(400, "code_expired", MSG.codeExpired);
  if (checked.result !== "verified") {
    console.error(`[identity] checkAccessCode failed for admin ${actor.id}: ${checked.reason || checked.result}`);
    return fail(503, "identity_unavailable", MSG.storeDown);
  }
  /* The same right code sent twice at once: the first one opened it. */
  if (track.used) return ok(MSG.opened(access.revealMinutes()), "identity_access", openState(actor.authId));
  track.used = true;
  access.grant(actor.authId, { adminId: actor.id, token: checked.token });
  /* Live's own rule: every look at real details is recorded. */
  await log.writeActivity({
    user: actor.user,
    logType: "Customer details unlocked",
    description: `${log.displayName(actor.user) || `Admin ${actor.id}`} entered an access code; real customer details are shown for the next ${access.revealMinutes()} minutes of use.`,
    newData: { minutes: access.revealMinutes() },
  });
  return ok(MSG.opened(access.revealMinutes()), "identity_access", openState(actor.authId));
};

/** A new code for the same request. */
const resend = async ({ challenge_id: challengeId }, actor) => {
  const claims = readChallenge(challengeId, actor);
  if (!claims) return fail(401, "challenge_expired", MSG.challengeExpired);
  if (access.isRevealed(actor.authId)) return ok(MSG.alreadyOpen, "identity_access", openState(actor.authId));
  const waited = Math.floor((Date.now() - Number(claims.sentAt)) / 1000);
  if (waited < RESEND_COOLDOWN_SECONDS) return fail(429, "resend_wait", MSG.resendWait(RESEND_COOLDOWN_SECONDS - waited), { resend_after_seconds: RESEND_COOLDOWN_SECONDS - waited });
  /* The count also lives here, not only in the signed challenge: an old challenge replayed must not restart it. */
  const track = trackOf(claims.cid);
  if (Number(claims.resends) >= MAX_RESENDS || track.resends >= MAX_RESENDS) return fail(429, "resend_limit", MSG.resendLimit);
  track.resends += 1;

  let asked = await laravel.resendAccessCode({ adminId: actor.id, otpId: claims.otp });
  /* Laravel only re-sends while the last code is still valid; after that, a fresh one. */
  if (asked.result === "expired") asked = await askForCode(actor);
  if (asked.result !== "sent" && asked.result !== "code_sent") {
    track.resends -= 1; // nothing was mailed, so it does not count
    return noCode(asked, actor);
  }
  return codeRequired(actor, { cid: claims.cid, otpId: asked.otpId, resends: Number(claims.resends) + 1 });
};

/** "Hide again" - the admin closes the window early. */
const close = async (actor) => {
  access.revoke(actor.authId);
  return ok(MSG.closed, "identity_access", { status: "closed", revealed: false, expires_in_seconds: 0, reveal_minutes: access.revealMinutes() });
};

/** Tests only. */
const _reset = () => tries.clear();

module.exports = { current, start, verify, resend, close, MSG, CODE_SECONDS, RESEND_COOLDOWN_SECONDS, MAX_RESENDS, _reset };
