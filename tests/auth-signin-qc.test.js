// Admin sign-in QC - the existing concept (owner decision 2026-10-24):
// password through Laravel /api/checkEmailPassword, admin roles only, and an
// emailed 6-digit code when dtm_user.is_2fa_enable = '1'.
// Every positive and negative path, through the real routes, with the tables
// in memory and Laravel stubbed. Nothing is sent, nothing touches a database.
const { test, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const jwt = require("jsonwebtoken");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const helper = require("../src/modules/auth/auth.helper");
const { PERMISSIONS } = require("../src/config/permissions");
const { requirePermission } = require("../src/middlewares/auth.middleware");
const fakeDb = require("./_fake-db");

const PASSWORD = "Correct-Horse-9";
const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 5, name: "Operation Manager", access_level: "admin", access_type: "selected" },
  { id: 6, name: "Customer", access_level: "front", access_type: "all" },
  { id: 7, name: "Operator", access_level: "admin", access_type: "exclude" },
];
const user = (id, extra = {}) => ({
  id,
  firstname: "Admin",
  lastname: "O****",
  email: "pd***********@g****.com",
  roll_id: 1,
  active: "1",
  is_deleted: "0",
  is_2fa_enable: "0",
  emailverification: "1",
  last_login_time: null,
  ...extra,
});
const REAL = {
  1: { email: "owner@sniffspace.example", lastname: "Owner" },
  2: { email: "twofa@sniffspace.example", lastname: "Secure" },
  3: { email: "customer@example.com", lastname: "Customer" },
  4: { email: "inactive@sniffspace.example", lastname: "Gone" },
  5: { email: "deleted@sniffspace.example", lastname: "Gone" },
  6: { email: "ops@sniffspace.example", lastname: "Manager" },
  7: { email: "operator@sniffspace.example", lastname: "Operator" },
  8: { email: "unverified@sniffspace.example", lastname: "Unverified" },
  9: { email: "unverified-twofa@sniffspace.example", lastname: "Unverified" },
  10: { email: "no-flag@sniffspace.example", lastname: "Unknown" },
};

let db;
let laravelCalls;
let laravelMode;
let sentEmails;
const realCheck = laravel.checkEmailPassword;
const realSend = laravel.sendEmail;

beforeEach(() => {
  helper.resetLockouts();
  db = fakeDb.install({
    Roll: ROLES,
    User: [
      user(1),
      user(2, { is_2fa_enable: "1" }),
      user(3, { roll_id: 6 }),
      user(4, { active: "0" }),
      user(5, { is_deleted: "1" }),
      user(6, { roll_id: 5 }),
      user(7, { roll_id: 7 }),
      user(8, { emailverification: "0" }),
      user(9, { emailverification: "0", is_2fa_enable: "1" }),
      user(10, { emailverification: null }),
    ],
    ModuleAction: [
      { id: 900, module_key: "mod_adminspace", action: "space_list" },
      { id: 901, module_key: "mod_adminbooking", action: "booking_list" },
      { id: 902, module_key: "mod_banner", action: "banner_list" },
    ],
    RollAction: [
      { id: 1, roll_id: 5, action_id: 900 },
      { id: 2, roll_id: 5, action_id: 902 },
      { id: 3, roll_id: 7, action_id: 901 },
    ],
  });
  laravelCalls = [];
  laravelMode = "normal";
  sentEmails = [];
  laravel.checkEmailPassword = async (email, password) => {
    laravelCalls.push({ email, password });
    if (laravelMode === "down") return { result: "unavailable", reason: "timeout" };
    const id = Number(Object.keys(REAL).find((k) => REAL[k].email === email));
    if (!id || password !== PASSWORD) return { result: "invalid" };
    return { result: "valid", user: { id, ...REAL[id] } };
  };
  laravel.sendEmail = async (msg) => {
    sentEmails.push(msg);
    return { sent: true };
  };
});
afterEach(() => {
  db.restore();
  laravel.checkEmailPassword = realCheck;
  laravel.sendEmail = realSend;
  mock.restoreAll();
  delete process.env.ADMIN_OTP_EXPIRE_SECONDS;
});

const signIn = (body) => request(app).post("/api/auth/sign-in").send(body);
const me = (token) => request(app).get("/api/auth/me").set("Authorization", `Bearer ${token}`);
const allLogText = () => JSON.stringify([db.tables.ActivityLog, db.tables.LoginLog, db.tables.UserAuth]);

/* ===================== validation ===================== */

test("validation: missing / malformed email and password are 400 with the field named", async () => {
  const cases = [
    [{}, "email", /enter your email/],
    [{ email: "not-an-email", password: "x" }, "email", /valid email/],
    [{ email: "a@b.co" }, "password", /enter your password/],
    [{ email: "a@b.co", password: "" }, "password", /enter your password/],
    [{ email: "a@b.co", password: "x".repeat(129) }, "password", /too long/],
    [{ email: `${"a".repeat(60)}@${"b".repeat(127)}.com`, password: "x" }, "email", /too long/], // 192 characters: one over the column
    [{ email: "a@b.co", password: "x", extra: 1 }, "extra", /not allowed/],
  ];
  for (const [body, field, message] of cases) {
    const res = await signIn(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.success, "0");
    assert.equal(res.body.type, "validation");
    assert.equal(res.body.data.field, field);
    assert.match(res.body.message, message);
  }
  assert.equal(laravelCalls.length, 0, "an invalid form never reaches Laravel");
});

/* ===================== password step ===================== */

test("wrong password or unknown address: one neutral 401 - the screen cannot tell which", async () => {
  const wrong = await signIn({ email: REAL[1].email, password: "nope" });
  const unknown = await signIn({ email: "nobody@example.com", password: PASSWORD });
  for (const res of [wrong, unknown]) {
    assert.equal(res.status, 401);
    assert.equal(res.body.type, "invalid_credentials");
    assert.equal(res.body.message, "The email or password is not correct.");
  }
  assert.equal(db.tables.UserAuth.length, 0);
});

test("the address is trimmed and lower-cased before Laravel sees it; the password is passed untouched", async () => {
  const res = await signIn({ email: `  ${REAL[1].email.toUpperCase()} `, password: PASSWORD });
  assert.equal(res.status, 200);
  assert.deepEqual(laravelCalls[0], { email: REAL[1].email, password: PASSWORD });
});

test("Laravel unreachable: 503 with a 'try again' message, nothing written", async () => {
  laravelMode = "down";
  const res = await signIn({ email: REAL[1].email, password: PASSWORD });
  assert.equal(res.status, 503);
  assert.equal(res.body.type, "service_unavailable");
  assert.match(res.body.message, /not available right now/);
  assert.equal(db.tables.UserAuth.length + db.tables.LoginLog.length + db.tables.ActivityLog.length, 0);
});

test("five wrong passwords lock that address for 15 minutes - even the right password is then refused; another address is unaffected", async () => {
  for (let i = 0; i < 5; i++) assert.equal((await signIn({ email: REAL[1].email, password: `bad-${i}` })).status, 401);
  const locked = await signIn({ email: REAL[1].email, password: PASSWORD });
  assert.equal(locked.status, 429);
  assert.equal(locked.body.type, "rate_limit");
  assert.equal(laravelCalls.length, 5, "a locked address is not even sent to Laravel");
  assert.equal((await signIn({ email: REAL[2].email, password: PASSWORD })).status, 200, "other admins unaffected");
});

test("only admin roles: a customer with the right password is refused (403 not_admin), as are deactivated and deleted admins", async () => {
  const customer = await signIn({ email: REAL[3].email, password: PASSWORD });
  assert.equal(customer.status, 403);
  assert.equal(customer.body.type, "not_admin");
  assert.equal(customer.body.message, "This account cannot sign in to the admin panel.");

  for (const id of [4, 5]) {
    const res = await signIn({ email: REAL[id].email, password: PASSWORD });
    assert.equal(res.status, 403, `user ${id}`);
    assert.equal(res.body.type, "account_blocked");
    assert.match(res.body.message, /deactivated/);
  }
  assert.equal(db.tables.UserAuth.length, 0, "no session for any of them");
});

// myAdmin's check2fa_admin signs an admin in only when dtm_user.emailverification = '1'.
test("email not verified: the right password is refused (403 account_blocked, says why) - no session, no code sent", async () => {
  for (const id of [8, 9, 10]) {
    const res = await signIn({ email: REAL[id].email, password: PASSWORD });
    assert.equal(res.status, 403, `user ${id}`);
    assert.equal(res.body.type, "account_blocked");
    assert.match(res.body.message, /email address has not been verified/);
  }
  assert.equal(db.tables.UserAuth.length, 0, "no session row");
  assert.equal(sentEmails.length, 0, "no sign-in code is sent to an unverified admin");
});

test("admin without 2FA: signed in at once; session row, logs and last-login written in the right shapes, no secret anywhere", async () => {
  const res = await signIn({ email: REAL[1].email, password: PASSWORD, timezone: "Australia/Perth" });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, "1");
  assert.equal(res.body.data.status, "signed_in");
  const { token, user: who } = res.body.data;
  assert.equal(typeof token, "string");
  assert.deepEqual(who, {
    id: 1,
    name: "Admin Owner",
    email: REAL[1].email,
    role: { id: 1, name: "Administrator" },
    permissions: [...PERMISSIONS],
    avatar: "AO",
  });

  const [row] = db.tables.UserAuth;
  assert.match(row.twofa_key, /^node-admin:[0-9a-f]{64}$/, "only a hash of the session id is stored");
  assert.equal(row.username, "");
  assert.equal(row.password, "", "the admin's password is never stored (the old Laravel flow stores it encrypted; this one does not)");
  assert.equal(row.islogout, 0);
  assert.match(row.login_time, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(row.timezone, "Australia/Perth");

  const [activity] = db.tables.ActivityLog;
  assert.equal(activity.log_type, "Login success");
  assert.equal(activity.user_type, "Admin");
  assert.equal(activity.user_name, "Admin O****", "the masked name from dtm_user, as live's rows");
  assert.match(activity.description, /^pd\*+@g\*+\.com successfully logged In to the admin panel <br>/);
  assert.equal(activity.json_format, "0");

  const [login] = db.tables.LoginLog;
  assert.equal(login.action, "login");
  assert.equal(login.login_method, "password");
  assert.equal(login.platform, "web");
  assert.ok(login.createdAt instanceof Date);

  assert.match(db.tables.User.find((u) => u.id === 1).last_login_time, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, "Sydney wall clock, like every other dtm_user time");
  const text = allLogText();
  for (const secret of [PASSWORD, REAL[1].email, token]) assert.equal(text.includes(secret), false, `no "${secret.slice(0, 8)}…" in any row`);
});

/* ===================== the session ===================== */

test("/me: the token works; no token, a forged token, a token for another session and an expired token are all 401", async () => {
  const { token } = (await signIn({ email: REAL[1].email, password: PASSWORD })).body.data;
  const ok = await me(token);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.id, 1);

  assert.equal((await request(app).get("/api/auth/me")).status, 401);
  assert.equal((await me("garbage")).status, 401);

  const claims = jwt.decode(token);
  const forged = jwt.sign({ ...claims, sub: "3" }, "some-other-secret");
  assert.equal((await me(forged)).status, 401);

  const swapped = jwt.sign({ sid: "made-up", aid: claims.aid, name: "x", email: "" }, process.env.ADMIN_SESSION_SECRET, {
    algorithm: "HS256", subject: "1", issuer: "sniff-admin-node", expiresIn: "5m",
  });
  assert.equal((await me(swapped)).status, 401, "a valid signature with the wrong session id is refused");

  const expired = jwt.sign({ sid: claims.sid, aid: claims.aid, name: "x", email: "" }, process.env.ADMIN_SESSION_SECRET, {
    algorithm: "HS256", subject: "1", issuer: "sniff-admin-node", expiresIn: -10,
  });
  const res = await me(expired);
  assert.equal(res.status, 401);
  assert.match(res.body.message, /session has ended/);
  assert.equal(res.body.type, "login_token");
});

test("a change in EITHER admin takes effect on the next request: deactivated -> 403, made a customer -> 403", async () => {
  const { token } = (await signIn({ email: REAL[1].email, password: PASSWORD })).body.data;
  db.tables.User.find((u) => u.id === 1).active = "0";
  let res = await me(token);
  assert.equal(res.status, 403);
  assert.equal(res.body.type, "account_blocked");

  db.tables.User.find((u) => u.id === 1).active = "1";
  db.tables.User.find((u) => u.id === 1).roll_id = 6;
  res = await me(token);
  assert.equal(res.status, 403);
  assert.match(res.body.message, /no longer has admin access/);
});

// Like myAdmin, the email-verified rule is checked when signing in, not on every request.
test("email marked unverified AFTER signing in: the open session keeps working until sign-out", async () => {
  const { token } = (await signIn({ email: REAL[1].email, password: PASSWORD })).body.data;
  db.tables.User.find((u) => u.id === 1).emailverification = "0";
  const res = await me(token);
  assert.equal(res.status, 200);
});

test("sign-out closes the session row (islogout 1 + Sydney logout time) and the same token is refused afterwards", async () => {
  const { token } = (await signIn({ email: REAL[1].email, password: PASSWORD })).body.data;
  const out = await request(app).post("/api/auth/sign-out").set("Authorization", `Bearer ${token}`);
  assert.equal(out.status, 200);
  assert.equal(out.body.type, "signed_out");
  const [row] = db.tables.UserAuth;
  assert.equal(row.islogout, 1);
  assert.match(row.logout_time, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(db.tables.LoginLog.at(-1).action, "logout");
  const after = await me(token);
  assert.equal(after.status, 401);
  assert.match(after.body.message, /signed out/);
});

test("permissions come from the role through myAdmin's OWN action rows: all / selected / exclude; unmapped powers never reach a selected role", async () => {
  const ops = (await signIn({ email: REAL[6].email, password: PASSWORD })).body.data.user;
  assert.deepEqual(ops.permissions, ["spaces.view"], "selected: space_list -> spaces.view; banner_list maps to nothing here");
  assert.equal(ops.role.name, "Operation Manager");

  const operator = (await signIn({ email: REAL[7].email, password: PASSWORD })).body.data.user;
  assert.equal(operator.permissions.includes("bookings.view"), false, "exclude: the listed action is removed");
  assert.equal(operator.permissions.length, PERMISSIONS.length - 1);
});

test("requirePermission refuses an unknown key at start-up and a missing permission with 403", () => {
  assert.throws(() => requirePermission("spaces.fly"), /Unknown permission/);
  const mw = requirePermission("spaces.edit");
  let status = 0;
  let body = null;
  const res = { status(c) { status = c; return this; }, json(b) { body = b; return this; } };
  mw({ admin: { permissions: ["spaces.view"] } }, res, () => assert.fail("must not pass"));
  assert.equal(status, 403);
  assert.equal(body.type, "permission");
  let passed = false;
  mw({ admin: { permissions: ["spaces.edit"] } }, res, () => { passed = true; });
  assert.equal(passed, true);
});

/* ===================== the email-code step (is_2fa_enable = '1') ===================== */

const startTwoFa = async () => {
  const res = await signIn({ email: REAL[2].email, password: PASSWORD, timezone: "Australia/Sydney" });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.status, "code_required");
  const code = db.tables.OtpVerify.at(-1).otp;
  return { res, code, challenge: res.body.data.challenge_id };
};
const verify = (challenge_id, code) => request(app).post("/api/auth/verify-code").send({ challenge_id, code });

test("email unverified between the password and the code: the code step refuses it too, no session", async () => {
  const { code, challenge } = await startTwoFa();
  db.tables.User.find((u) => u.id === 2).emailverification = "0";
  const res = await verify(challenge, code);
  assert.equal(res.status, 403);
  assert.equal(res.body.type, "account_blocked");
  assert.match(res.body.message, /email address has not been verified/);
  assert.equal(db.tables.UserAuth.length, 0);
});

test("2FA: password accepted -> no session yet, a 6-digit code row in otp_verify/otp_sessions, the address shown masked, nothing sent in a test run", async () => {
  const { res, code } = await startTwoFa();
  assert.equal(db.tables.UserAuth.length, 0, "no session until the code is entered");
  assert.equal(res.body.data.masked_email, "tw***@s*********.example");
  assert.equal(res.body.data.expires_in_seconds, 90, "Laravel's own otpexpireTime");
  assert.equal(res.body.data.resend_after_seconds, 30);
  assert.match(code, /^\d{6}$/);
  const [otp] = db.tables.OtpVerify;
  const [otpSession] = db.tables.OtpSession;
  assert.equal(otp.user_id, 2);
  assert.equal(otp.session_id, otpSession.id);
  assert.match(otp.expired_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, "Sydney wall clock, as Laravel writes it");
  assert.equal(otpSession.attempt, "0");
  assert.equal(sentEmails.length, 0, "the send guard blocks every test run");
  assert.equal(JSON.stringify(res.body).includes(code), false, "the code is never in the answer");
});

test("2FA: the right code signs in (method password_email_otp) and cannot be used twice", async () => {
  const { code, challenge } = await startTwoFa();
  const ok = await verify(challenge, code);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.status, "signed_in");
  assert.equal(ok.body.data.user.email, REAL[2].email);
  assert.equal(db.tables.LoginLog.at(-1).login_method, "password_email_otp");
  assert.equal(db.tables.OtpVerify[0].last_otp_verified, "verified");
  assert.notEqual(db.tables.OtpVerify[0].last_otp_verified, code);
  assert.equal(db.tables.OtpSession[0].status, 1);

  const again = await verify(challenge, code);
  assert.equal(again.status, 401);
  assert.equal(again.body.type, "code_used");
  assert.equal(db.tables.UserAuth.length, 1, "still exactly one session");
});

test("2FA: wrong codes count down, the fifth locks the code, and the right code is then refused", async () => {
  const { code, challenge } = await startTwoFa();
  const wrong = code === "000000" ? "111111" : "000000";
  for (let left = 4; left >= 1; left--) {
    const res = await verify(challenge, wrong);
    assert.equal(res.status, 400);
    assert.equal(res.body.type, "code_wrong");
    assert.equal(res.body.data.tries_left, left);
    assert.match(res.body.message, new RegExp(`${left} ${left === 1 ? "try" : "tries"} left`));
  }
  const fifth = await verify(challenge, wrong);
  assert.equal(fifth.status, 429);
  assert.equal(fifth.body.type, "code_locked");
  const right = await verify(challenge, code);
  assert.equal(right.status, 429, "locked means locked");
  assert.equal(db.tables.UserAuth.length, 0);
  assert.equal(db.tables.OtpSession[0].attempt, "5");
});

test("2FA: an expired code is refused with a 'request a new code' message", async () => {
  const { code, challenge } = await startTwoFa();
  const later = Date.now() + 91 * 1000;
  mock.method(Date, "now", () => later);
  const res = await verify(challenge, code);
  assert.equal(res.status, 400);
  assert.equal(res.body.type, "code_expired");
  assert.match(res.body.message, /Request a new code/);
});

test("2FA: a tampered or foreign challenge is refused; the code format is validated", async () => {
  const { code, challenge } = await startTwoFa();
  assert.equal((await verify(`${challenge}x`, code)).status, 401);
  const foreign = jwt.sign({ purpose: "admin-otp", sub: "1", otp: 1, os: 1, oexp: Date.now() + 60000 }, "other-secret");
  assert.equal((await verify(foreign, code)).status, 401);
  const { iss: _iss, iat: _iat, exp: _exp, ...payload } = jwt.decode(challenge);
  const other = jwt.sign({ ...payload, sub: "1" }, process.env.ADMIN_SESSION_SECRET, { algorithm: "HS256", issuer: "sniff-admin-node", expiresIn: 600 });
  assert.equal((await verify(other, code)).status, 401, "a code belongs to the user it was made for");
  for (const bad of ["12345", "1234567", "abcdef", ""]) {
    const res = await verify(challenge, bad);
    assert.equal(res.status, 400, bad);
    assert.equal(res.body.type, "validation");
  }
});

test("2FA: resend waits 30 s, then issues a NEW code (the old one stops working), at most 3 times", async () => {
  const { code: first, challenge } = await startTwoFa();
  const tooSoon = await request(app).post("/api/auth/resend-code").send({ challenge_id: challenge });
  assert.equal(tooSoon.status, 429);
  assert.equal(tooSoon.body.type, "resend_wait");

  let now = Date.now() + 31 * 1000;
  mock.method(Date, "now", () => now);
  const res = await request(app).post("/api/auth/resend-code").send({ challenge_id: challenge });
  assert.equal(res.status, 200);
  const second = db.tables.OtpVerify.at(-1).otp;
  assert.equal(db.tables.OtpVerify.length, 2);
  assert.equal(db.tables.OtpSession.length, 1, "same otp session, as Laravel's resend");
  const next = res.body.data.challenge_id;

  if (first !== second) assert.equal((await verify(next, first)).status, 400, "the first code is not the new challenge's code");

  let current = next;
  for (let i = 0; i < 2; i++) {
    now += 31 * 1000;
    const r = await request(app).post("/api/auth/resend-code").send({ challenge_id: current });
    assert.equal(r.status, 200);
    current = r.body.data.challenge_id;
  }
  now += 31 * 1000;
  const limit = await request(app).post("/api/auth/resend-code").send({ challenge_id: current });
  assert.equal(limit.status, 429);
  assert.equal(limit.body.type, "resend_limit");

  const latest = db.tables.OtpVerify.at(-1).otp;
  const signedIn = await verify(current, latest);
  assert.equal(signedIn.status, 200, "the newest code signs in");
});

test("maskEmail keeps two letters and the domain shape", () => {
  assert.equal(helper.maskEmail("pdas@gmail.com"), "pd**@g****.com");
  assert.equal(helper.maskEmail("a@b.co"), "a@b.co");
  assert.equal(helper.maskEmail("ab@mail.example.com.au"), "ab@m***.example.com.au");
});
