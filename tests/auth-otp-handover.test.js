const { test, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const fakeDb = require("./_fake-db");
const laravel = require("../src/services/laravel.service");
const mail = require("../src/services/mail.service");
const auth = require("../src/modules/auth/auth.helper");

const req = { ip: "127.0.0.1", headers: {} };
const credentials = { email: "admin@example.invalid", password: "fixture" };
let db;
let now;
let sent;

beforeEach(() => {
  db = fakeDb.install({
    Roll: [{ id: 1, access_level: "all", access_type: "all", name: "Administrator" }],
    User: [{ id: 700, roll_id: 1, active: "1", is_deleted: "0", emailverification: "1", is_2fa_enable: "1" }],
  });
  sent = [];
  now = Date.now();
  mock.method(Date, "now", () => now);
  mock.method(laravel, "checkEmailPassword", async () => ({ result: "valid", user: { id: 700, email: credentials.email } }));
  mock.method(mail, "sendAdminSignInCode", async ({ code }) => {
    sent.push(code);
    return { sent: true };
  });
});

afterEach(() => {
  db.restore();
  mock.restoreAll();
});

/** Starts a synthetic email challenge using only the in-memory provider.
 * @returns {Promise<object>} The challenge and verification fields.
 */
async function start() {
  const response = await auth.signIn(credentials, req);
  assert.equal(response.type, "code_required");
  return { challenge_id: response.data.challenge_id, code: sent[0] };
}

test("one resend retires the earlier challenge even when a second browser retries it", async () => {
  const initial = await start();
  now += 30_000;
  const results = await Promise.all([auth.resendCode(initial), auth.resendCode(initial)]);
  assert.equal(results.filter(result => result.type === "code_required").length, 1);
  assert.equal(sent.length, 2);
  assert.equal((await auth.verifyCode(initial, req)).type, "code_used");
  const { challenge_id } = results.find(result => result.code === 200).data;
  assert.equal((await auth.verifyCode({ challenge_id, code: sent[1] }, req)).type, "signed_in");
  assert.equal(db.tables.UserAuth.length, 1);
});

test("a granted challenge cannot create a second grant by resending", async () => {
  const initial = await start();
  assert.equal((await auth.verifyCode(initial, req)).type, "signed_in");
  now += 30_000;
  assert.equal((await auth.resendCode(initial)).type, "code_used");
  assert.equal(db.tables.OtpVerify[0].last_otp_verified, "verified");
  assert.equal(sent.length, 1);
});

test("failed delivery leaves the earlier challenge usable until its original expiry", async () => {
  const initial = await start();
  now += 30_000;
  mail.sendAdminSignInCode.mock.mockImplementation(async () => ({ sent: false }));
  assert.equal((await auth.resendCode(initial)).type, "send_failed");
  assert.equal((await auth.verifyCode(initial, req)).type, "signed_in");
});

test("parallel mistakes count towards the same ceiling and prevent another delivery", async () => {
  const initial = await start();
  const wrong = { ...initial, code: initial.code === "000000" ? "111111" : "000000" };
  await Promise.all(Array.from({ length: 5 }, () => auth.verifyCode(wrong, req)));
  assert.equal(db.tables.OtpSession[0].attempt, "5");
  assert.equal((await auth.verifyCode(initial, req)).type, "code_locked");
  now += 30_000;
  assert.equal((await auth.resendCode(initial)).type, "code_locked");
  assert.equal(sent.length, 1);
});

test("the code expires at the boundary", async () => {
  const initial = await start();
  now += 90_000;
  assert.equal((await auth.verifyCode(initial, req)).type, "code_expired");
});

test("identity errors do not enter console output", async () => {
  const logged = [];
  mock.method(console, "error", (...args) => logged.push(args));
  laravel.checkEmailPassword.mock.mockImplementation(async () => ({ result: "unavailable", reason: credentials.email }));
  assert.equal((await auth.signIn(credentials, req)).code, 503);
  assert.equal(JSON.stringify(logged).includes(credentials.email), false);
});

test("verification and resend refuse a challenge detached from its original audit record", async () => {
  const initial = await start();
  db.tables.OtpSession[0].id = 256;
  db.tables.OtpVerify[0].session_id = 256;
  now += 31_000;
  assert.equal((await auth.resendCode(initial)).type, "challenge_expired");
  assert.equal((await auth.verifyCode(initial, req)).type, "challenge_expired");
  assert.equal(sent.length, 1);
});
