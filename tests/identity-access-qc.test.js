// The access code that unlocks a customer's real email, mobile, surname and bank details -
// myAdmin's own flow through the encryption service (owner 2026-11-26: customer data "jesa old
// me"; replaces CHANGE-2820's own codes). Laravel is the fake below, answering the way
// sniff-laravel-encryption UserController.php does: nothing leaves this test.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const laravel = require("../src/services/laravel.service");
const guard = require("../src/services/send-guard.service");
const log = require("../src/helpers/log.helper");
const access = require("../src/services/identity-access.service");
const helper = require("../src/modules/identity/identity.helper");

const ADMIN = { id: 1641, authId: 55, user: { id: 1641, firstname: "Admin", lastname: "E****", email: "ad***@ex***.test" } };
const OTHER_SESSION = { ...ADMIN, authId: 56 };
const OTHER_ADMIN = { id: 1700, authId: 57, user: { id: 1700, firstname: "Other", lastname: "A****", email: "ot***@ex***.test" } };

/* ---------------- a fake encryption service ---------------- */

let fake;
let calls;
let logged;
let offset;
const realPost = laravel.client.postForm;
const realBlocked = guard.isBlocked;
const realWrite = log.writeActivity;
const realNow = Date.now;
const later = (seconds) => {
  offset += seconds * 1000;
};
const reply = (body) => ({ ok: true, httpStatus: 200, body });

const fakeLaravel = async (path, f) => {
  calls.push({ path, fields: { ...f } });
  if (fake.down) return { ok: false, reason: "timeout" };
  /* checkUserProficeAaccess / reSendProfileAccess: a 6-digit code, 90 seconds, emailed to `userid`. */
  const sendCode = () => {
    if (fake.mailFails) return null;
    const id = String((fake.nextOtp += 1));
    const code = String(100000 + Number(id));
    fake.otps.set(id, { userid: String(f.userid), code, until: Date.now() + 90 * 1000 });
    fake.mails.push({ to: `user ${f.userid}`, code });
    return id;
  };
  if (path === "/api/getUserData") {
    if (fake.adminMissing) return reply({ status: "0", userid: "x", message: "User not found" });
    const t = fake.tokens.get(String(f.token));
    if (t && t.userid === String(f.userid) && t.until >= Date.now()) {
      t.until = Date.now() + 30 * 60 * 1000;
      return reply({ status: "1", message: "success", verified: "1", otpId: "", data: { lastname: "Real", email: "real@example.test", mobile: "0400000000", gender: "", id: f.otheruserid } });
    }
    const id = sendCode();
    if (!id) return reply({ status: "0", message: "We could not send the access code.", verified: "0", otpId: "" });
    return reply({ status: "1", message: "Profile not verified", verified: "0", otpId: Number(id), data: { lastname: "", email: "", mobile: "", gender: "" } });
  }
  if (path === "/api/checkAccessCode") {
    const o = fake.otps.get(String(f.otpid));
    if (!o || o.code !== String(f.code)) return reply({ result: "error", code: "0", reqMsg: "Otp not found." });
    if (Date.now() > o.until) return reply({ result: "error", code: "2", reqMsg: "Otp has been expired." });
    const token = `ENC-TOKEN-${fake.tokens.size + 1}`;
    fake.tokens.set(token, { userid: String(f.userid), until: Date.now() + 30 * 60 * 1000 });
    return reply({ result: "success", code: "1", token, reqMsg: "Profile verified", firsttime: 0, data: {} });
  }
  if (path === "/api/reSendProfileAccess") {
    const o = fake.otps.get(String(f.accessotpId));
    if (!o) return reply({ status: "3", message: "Not found", otpId: "" });
    if (Date.now() > o.until) return reply({ status: "0", message: "expire", otpId: "" });
    const id = sendCode();
    if (!id) return reply({ status: "0", message: "We could not send the access code.", otpId: "" });
    return reply({ status: "1", message: "success", otpId: Number(id) });
  }
  return { ok: false, reason: "network" };
};

beforeEach(() => {
  access._reset();
  helper._reset();
  fake = { otps: new Map(), tokens: new Map(), nextOtp: 800, mails: [], down: false, mailFails: false, adminMissing: false };
  calls = [];
  logged = [];
  offset = 0;
  Date.now = () => realNow() + offset;
  laravel.client.postForm = fakeLaravel;
  /* Laravel is the fake above, so nothing can leave even with the switch open. */
  guard.isBlocked = () => false;
  log.writeActivity = async (entry) => {
    logged.push(entry);
    return true;
  };
});

afterEach(() => {
  access._reset();
  helper._reset();
  Date.now = realNow;
  laravel.client.postForm = realPost;
  guard.isBlocked = realBlocked;
  log.writeActivity = realWrite;
});

const lastCode = () => fake.mails[fake.mails.length - 1].code;
const checks = () => calls.filter((c) => c.path === "/api/checkAccessCode").length;
const claimsOf = (challenge) => JSON.parse(Buffer.from(String(challenge).split(".")[1], "base64url").toString());
/** The same challenge with fields changed - the signer's own claims are dropped, not blanked. */
const reSign = ({ iat, exp, iss, ...claims }, secret = process.env.ADMIN_SESSION_SECRET) =>
  require("jsonwebtoken").sign(claims, secret, { algorithm: "HS256", expiresIn: "10m", issuer: "sniff-admin-node" });
const unlock = async (actor = ADMIN) => {
  const started = await helper.start(actor);
  const opened = await helper.verify({ challenge_id: started.data.challenge_id, code: lastCode() }, actor);
  assert.equal(opened.status, "1", opened.message);
  return opened;
};

/* ---------------- the gate ---------------- */

test("a fresh session sees nothing real until a code is entered - and asking where it stands calls nobody", async () => {
  const r = await helper.current(ADMIN);
  assert.equal(r.data.revealed, false);
  assert.equal(r.data.status, "closed");
  assert.equal(access.credentials(ADMIN.authId), null);
  assert.equal(calls.length, 0);
});

test("start asks Laravel for the ADMIN'S OWN code, as myAdmin's getUserData does - never with a customer", async () => {
  const r = await helper.start(ADMIN);
  assert.equal(r.status, "1");
  assert.equal(r.type, "identity_access_code_required");
  assert.deepEqual(calls, [{ path: "/api/getUserData", fields: { userid: "1641", sendcode: "0", token: "", otheruserid: "0", isBankAccess: "0", bankId: "0" } }]);
  assert.deepEqual(fake.mails.map((m) => m.to), ["user 1641"]);
  assert.equal(r.data.status, "code_required");
  assert.equal(r.data.expires_in_seconds, 90, "Laravel's own code lifetime");
  assert.equal(r.data.resend_after_seconds, 30);
  assert.equal(r.data.sent, true);
  assert.equal(r.data.masked_email, "ad***@ex***.test", "the masked copy the main table already holds");
  assert.equal(claimsOf(r.data.challenge_id).otp, "801", "the challenge carries Laravel's code id");
  assert.ok(!JSON.stringify(r).includes(lastCode()), "the code itself never comes back");
});

test("the right code gives this session Laravel's token for 29 minutes - one minute inside Laravel's 30", async () => {
  const started = await helper.start(ADMIN);
  const r = await helper.verify({ challenge_id: started.data.challenge_id, code: lastCode() }, ADMIN);
  assert.equal(r.status, "1");
  assert.equal(r.data.revealed, true);
  assert.equal(r.data.reveal_minutes, 29);
  assert.ok(r.data.expires_in_seconds > 28 * 60 && r.data.expires_in_seconds <= 29 * 60, String(r.data.expires_in_seconds));
  assert.deepEqual(calls[1], { path: "/api/checkAccessCode", fields: { userid: "1641", code: lastCode(), otpid: "801", otheruserid: "0", isBankAccess: "0", bankId: "0" } });
  assert.deepEqual(access.credentials(ADMIN.authId), { adminId: 1641, token: "ENC-TOKEN-1" });
  assert.ok(!JSON.stringify(r).includes("ENC-TOKEN"), "Laravel's token never leaves the server");
});

test("a wrong code says how many tries are left; five lock it, and then even the right code is refused without asking Laravel", async () => {
  const started = await helper.start(ADMIN);
  for (let left = 4; left >= 1; left--) {
    const r = await helper.verify({ challenge_id: started.data.challenge_id, code: "000000" }, ADMIN);
    assert.equal(r.code, 400);
    assert.equal(r.type, "code_wrong");
    assert.equal(r.data.tries_left, left);
  }
  const fifth = await helper.verify({ challenge_id: started.data.challenge_id, code: "000000" }, ADMIN);
  assert.equal(fifth.code, 429);
  assert.equal(fifth.type, "code_locked");
  const before = checks();
  const right = await helper.verify({ challenge_id: started.data.challenge_id, code: lastCode() }, ADMIN);
  assert.equal(right.type, "code_locked");
  assert.equal(checks(), before, "a locked request does not reach Laravel (Laravel itself counts nothing)");
  assert.equal(access.isRevealed(ADMIN.authId), false);
});

test("wrong codes sent all at once cannot get past the limit", async () => {
  const started = await helper.start(ADMIN);
  const answers = await Promise.all(Array.from({ length: 8 }, () => helper.verify({ challenge_id: started.data.challenge_id, code: "000000" }, ADMIN)));
  assert.equal(checks(), 5, "only five tries ever reached Laravel");
  assert.equal(answers.filter((a) => a.type === "code_locked").length, 4);
});

test("a code works once", async () => {
  const started = await helper.start(ADMIN);
  const code = lastCode();
  await helper.verify({ challenge_id: started.data.challenge_id, code }, ADMIN);
  const again = await helper.verify({ challenge_id: started.data.challenge_id, code }, ADMIN);
  assert.equal(again.code, 401);
  assert.equal(again.type, "code_used");
});

test("the right code sent twice at once opens the window once: one token kept, one log line", async () => {
  const started = await helper.start(ADMIN);
  const code = lastCode();
  const both = await Promise.all([1, 2].map(() => helper.verify({ challenge_id: started.data.challenge_id, code }, ADMIN)));
  assert.deepEqual(both.map((r) => r.status), ["1", "1"]);
  assert.equal(logged.length, 1);
  assert.deepEqual(access.credentials(ADMIN.authId), { adminId: 1641, token: "ENC-TOKEN-1" });
});

test("an expired code is refused - by Node before asking, and when Laravel's own clock says so (not a wrong try)", async () => {
  const first = await helper.start(ADMIN);
  later(91);
  const late = await helper.verify({ challenge_id: first.data.challenge_id, code: lastCode() }, ADMIN);
  assert.equal(late.type, "code_expired");
  assert.equal(checks(), 0, "Node knew it had expired");

  const second = await helper.start(ADMIN);
  fake.otps.get(claimsOf(second.data.challenge_id).otp).until = Date.now() - 1;
  const r = await helper.verify({ challenge_id: second.data.challenge_id, code: lastCode() }, ADMIN);
  assert.equal(r.code, 400);
  assert.equal(r.type, "code_expired");
  const wrong = await helper.verify({ challenge_id: second.data.challenge_id, code: "000000" }, ADMIN);
  assert.equal(wrong.data.tries_left, 4, "Laravel's 'expired' did not cost a try");
});

test("another session, or another admin, cannot use this session's challenge", async () => {
  const started = await helper.start(ADMIN);
  for (const who of [OTHER_SESSION, OTHER_ADMIN]) {
    const r = await helper.verify({ challenge_id: started.data.challenge_id, code: lastCode() }, who);
    assert.equal(r.code, 401);
    assert.equal(r.type, "challenge_expired");
    assert.equal(access.isRevealed(who.authId), false);
  }
  assert.equal(checks(), 0);
});

test("a challenge changed by hand (another code id, signed with another key) is refused", async () => {
  const started = await helper.start(ADMIN);
  const forged = reSign({ ...claimsOf(started.data.challenge_id), otp: "999" }, "not-the-server-secret-0123456789abcdef");
  const r = await helper.verify({ challenge_id: forged, code: lastCode() }, ADMIN);
  assert.equal(r.type, "challenge_expired");
  assert.equal(checks(), 0);
});

test("asking again while the window is open sends NO new code - start or resend", async () => {
  const started = await helper.start(ADMIN);
  await helper.verify({ challenge_id: started.data.challenge_id, code: lastCode() }, ADMIN);
  const before = calls.length;
  const again = await helper.start(ADMIN);
  later(31);
  const resent = await helper.resend({ challenge_id: started.data.challenge_id }, ADMIN);
  assert.equal(again.data.status, "open");
  assert.equal(resent.data.status, "open");
  assert.equal(calls.length, before);
  assert.equal(fake.mails.length, 1);
});

test("resend waits 30 seconds, then Laravel re-sends; the new code works and the tries carry over", async () => {
  const started = await helper.start(ADMIN);
  await helper.verify({ challenge_id: started.data.challenge_id, code: "000000" }, ADMIN);
  const early = await helper.resend({ challenge_id: started.data.challenge_id }, ADMIN);
  assert.equal(early.code, 429);
  assert.equal(early.type, "resend_wait");
  later(31);
  const r = await helper.resend({ challenge_id: started.data.challenge_id }, ADMIN);
  assert.equal(r.status, "1");
  assert.deepEqual(calls[calls.length - 1], { path: "/api/reSendProfileAccess", fields: { userid: "1641", accessotpId: "801" } });
  assert.equal(claimsOf(r.data.challenge_id).otp, "802");
  const wrong = await helper.verify({ challenge_id: r.data.challenge_id, code: "000000" }, ADMIN);
  assert.equal(wrong.data.tries_left, 3, "the wrong code before the resend still counts");
  const opened = await helper.verify({ challenge_id: r.data.challenge_id, code: lastCode() }, ADMIN);
  assert.equal(opened.status, "1");
});

test("resend after the last code expired asks for a fresh one (Laravel will not re-send an expired code)", async () => {
  const started = await helper.start(ADMIN);
  later(95);
  const r = await helper.resend({ challenge_id: started.data.challenge_id }, ADMIN);
  assert.equal(r.status, "1");
  assert.deepEqual(calls.slice(-2).map((c) => c.path), ["/api/reSendProfileAccess", "/api/getUserData"]);
  assert.equal(fake.mails.length, 2);
  const opened = await helper.verify({ challenge_id: r.data.challenge_id, code: lastCode() }, ADMIN);
  assert.equal(opened.status, "1");
});

test("at most three resends per request", async () => {
  let challenge = (await helper.start(ADMIN)).data.challenge_id;
  for (let i = 0; i < 3; i++) {
    later(31);
    const r = await helper.resend({ challenge_id: challenge }, ADMIN);
    assert.equal(r.status, "1", r.message);
    challenge = r.data.challenge_id;
  }
  later(31);
  const fourth = await helper.resend({ challenge_id: challenge }, ADMIN);
  assert.equal(fourth.code, 429);
  assert.equal(fourth.type, "resend_limit");
  assert.equal(fake.mails.length, 4);
});

/* ---------------- the kill-switch: Laravel emails the code itself, so Node does not ask ---------------- */

test("while sending is switched off, no code is asked for: start and resend never reach Laravel", async () => {
  const started = await helper.start(ADMIN);
  guard.isBlocked = () => true;
  const before = calls.length;
  const r = await helper.start({ ...ADMIN, authId: 77 });
  assert.equal(r.status, "0");
  assert.equal(r.code, 503);
  assert.equal(r.type, "sends_blocked");
  later(31);
  const again = await helper.resend({ challenge_id: started.data.challenge_id }, ADMIN);
  assert.equal(again.type, "sends_blocked");
  assert.equal(calls.length, before, "nothing left Node");
  assert.equal(fake.mails.length, 1);
});

/* ---------------- when Laravel cannot help ---------------- */

test("Laravel not answering: no code is invented", async () => {
  fake.down = true;
  const r = await helper.start(ADMIN);
  assert.equal(r.code, 503);
  assert.equal(r.type, "identity_unavailable");
});

test("a code Laravel could not send is reported instead of waiting for a code nobody has", async () => {
  fake.mailFails = true;
  const r = await helper.start(ADMIN);
  assert.equal(r.code, 502);
  assert.equal(r.type, "code_not_sent");
});

test("an admin the sign-in service does not know is told", async () => {
  fake.adminMissing = true;
  const r = await helper.start(ADMIN);
  assert.equal(r.code, 409);
  assert.equal(r.type, "no_address");
});

test("Laravel down while a code is checked: refused, and not counted as a wrong try", async () => {
  const started = await helper.start(ADMIN);
  fake.down = true;
  const r = await helper.verify({ challenge_id: started.data.challenge_id, code: lastCode() }, ADMIN);
  assert.equal(r.code, 503);
  assert.equal(access.isRevealed(ADMIN.authId), false);
  fake.down = false;
  const wrong = await helper.verify({ challenge_id: started.data.challenge_id, code: "000000" }, ADMIN);
  assert.equal(wrong.data.tries_left, 4);
});

/* ---------------- the window ---------------- */

test("the window closes on request, and signing out ends it too", async () => {
  await unlock();
  await helper.close(ADMIN);
  assert.equal(access.isRevealed(ADMIN.authId), false);
  assert.equal(access.credentials(ADMIN.authId), null);
  access.grant(ADMIN.authId, { adminId: ADMIN.id, token: "T" });
  access.revoke(ADMIN.authId);
  assert.equal(access.isRevealed(ADMIN.authId), false);
});

test("the window moves forward only when Laravel accepted the token - looking at it does not move it", () => {
  access.grant(ADMIN.authId, { adminId: ADMIN.id, token: "ENC-1" });
  later(20 * 60);
  assert.equal(access.state(ADMIN.authId).expires_in_seconds, 9 * 60, "reading the state does not slide it");
  access.touch(ADMIN.authId, "ENC-OTHER");
  assert.equal(access.state(ADMIN.authId).expires_in_seconds, 9 * 60, "another token does not move it");
  access.touch(ADMIN.authId, "ENC-1");
  assert.equal(access.state(ADMIN.authId).expires_in_seconds, 29 * 60);
  later(29 * 60);
  assert.equal(access.isRevealed(ADMIN.authId), false, "29 minutes without a Laravel read ends it");
  assert.equal(access.credentials(ADMIN.authId), null);
});

test("a session id that is not a real one, or a grant without an admin or a token, opens nothing", () => {
  for (const bad of [0, -1, null, undefined, NaN, {}, "", "abc", 1.5]) {
    access.grant(bad, { adminId: 1, token: "T" });
    assert.equal(access.isRevealed(bad), false, String(bad));
  }
  access.grant(55, { adminId: 0, token: "T" });
  access.grant(55, { adminId: 1, token: "" });
  access.grant(55, {});
  assert.equal(access.isRevealed(55), false);
});

test("the same session reads the same whether its id arrives as a number or as text", () => {
  access.grant("55", { adminId: 1, token: "T" });
  assert.equal(access.isRevealed(55), true);
  access.revoke(55);
  assert.equal(access.isRevealed("55"), false);
});

test("every unlock is written to the site log - without the code or Laravel's token", async () => {
  await unlock();
  assert.equal(logged.length, 1);
  assert.equal(logged[0].logType, "Customer details unlocked");
  assert.match(logged[0].description, /access code/i);
  const text = JSON.stringify(logged[0]);
  assert.doesNotMatch(text, /\b[0-9]{6}\b/);
  assert.doesNotMatch(text, /ENC-TOKEN/);
});
