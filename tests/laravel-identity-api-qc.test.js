// The encryption service's identity routes, called the way myAdmin calls them
// (helper/system_helper.php getUserData / checkAccessCode / reSendProfileAccess /
// updateUserProfile). The HTTP client is replaced: nothing leaves the test.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const laravel = require("../src/services/laravel.service");
const guard = require("../src/services/send-guard.service");

let calls;
let answer;
const realPost = laravel.client.postForm;
const realBlocked = guard.isBlocked;
beforeEach(() => {
  /* The client is replaced below, so nothing can leave even with the switch open. */
  guard.isBlocked = () => false;
  calls = [];
  answer = { ok: true, httpStatus: 200, body: {} };
  laravel.client.postForm = async (path, fields) => {
    calls.push({ path, fields });
    return typeof answer === "function" ? answer(path, fields) : answer;
  };
});
afterEach(() => {
  laravel.client.postForm = realPost;
  guard.isBlocked = realBlocked;
});

test("while sending is switched off, the two calls that make Laravel email a code are never made", async () => {
  guard.isBlocked = () => true;
  assert.deepEqual(await laravel.getUserData({ adminId: 1, customerId: 42, token: "T" }), { result: "blocked" });
  assert.deepEqual(await laravel.resendAccessCode({ adminId: 1, otpId: "812" }), { result: "blocked" });
  assert.equal(calls.length, 0, "no request left Node");
  answer = { ok: true, httpStatus: 200, body: { result: "error", code: "0" } };
  assert.equal((await laravel.checkAccessCode({ adminId: 1, code: "123456", otpId: "812" })).result, "wrong", "checking a code sends nothing, so it still runs");
});

/* ---------------- getUserData: one person's real details, behind the admin's code ---------------- */

test("getUserData asks for the CUSTOMER's details with the ADMIN's id and token (myAdmin's call)", async () => {
  answer = { ok: true, httpStatus: 200, body: { status: "1", verified: "1", otpId: "", data: { lastname: "Smith", email: "s@x.example", mobile: "0412345678", gender: "Female", id: "42" } } };
  const got = await laravel.getUserData({ adminId: 1, customerId: 42, token: "ENC-TOKEN" });
  assert.deepEqual(calls, [{ path: "/api/getUserData", fields: { userid: "1", sendcode: "0", token: "ENC-TOKEN", otheruserid: "42", isBankAccess: "0", bankId: "0" } }]);
  assert.deepEqual(got, { result: "verified", data: { lastname: "Smith", email: "s@x.example", mobile: "0412345678", gender: "Female" } });
});

test("getUserData without a valid token: Laravel has emailed the admin a code - its id comes back, no details", async () => {
  answer = { ok: true, httpStatus: 200, body: { status: "1", verified: "0", otpId: 812, data: { lastname: "", email: "", mobile: "", gender: "" } } };
  assert.deepEqual(await laravel.getUserData({ adminId: 1, customerId: 0, token: "" }), { result: "code_sent", otpId: "812" });
});

test("getUserData: a code that could not be sent, a person not found, Laravel down", async () => {
  answer = { ok: true, httpStatus: 200, body: { status: "0", verified: "0", otpId: "", message: "We could not send the access code." } };
  assert.deepEqual(await laravel.getUserData({ adminId: 1, customerId: 0, token: "" }), { result: "code_not_sent", message: "We could not send the access code." });
  answer = { ok: true, httpStatus: 200, body: { status: "0", userid: "x 42", message: "User not found" } };
  assert.deepEqual(await laravel.getUserData({ adminId: 1, customerId: 42, token: "T" }), { result: "not_found" });
  answer = { ok: true, httpStatus: 500, body: { status: "error", message: "boom" } };
  assert.equal((await laravel.getUserData({ adminId: 1, customerId: 42, token: "T" })).result, "unavailable");
  answer = { ok: false, reason: "timeout" };
  assert.deepEqual(await laravel.getUserData({ adminId: 1, customerId: 42, token: "T" }), { result: "unavailable", reason: "timeout" });
});

test("getUserData for a bank account sends isBankAccess and the bank id, and returns the account fields", async () => {
  answer = { ok: true, httpStatus: 200, body: { status: "1", verified: "1", data: { account_holder_name: "S Smith", bank_name: "CBA", bsb_code: "062000", account_number: "12345678", lastname: "Smith", email: "s@x.example", mobile: "0412" } } };
  const got = await laravel.getUserData({ adminId: 1, customerId: 42, token: "T", bankId: 7 });
  assert.equal(calls[0].fields.isBankAccess, "1");
  assert.equal(calls[0].fields.bankId, "7");
  assert.equal(got.result, "verified");
  assert.equal(got.data.account_number, "12345678");
});

/* ---------------- checkAccessCode / resend ---------------- */

test("checkAccessCode: the right code gives Laravel's (encrypted) token; an old or wrong code says which", async () => {
  answer = { ok: true, httpStatus: 200, body: { result: "success", code: "1", token: "ENC-TOKEN", reqMsg: "Profile verified", data: { lastname: "Admin" } } };
  assert.deepEqual(await laravel.checkAccessCode({ adminId: 1, code: "123456", otpId: "812" }), { result: "verified", token: "ENC-TOKEN" });
  assert.deepEqual(calls[0], { path: "/api/checkAccessCode", fields: { userid: "1", code: "123456", otpid: "812", otheruserid: "0", isBankAccess: "0", bankId: "0" } });
  answer = { ok: true, httpStatus: 200, body: { result: "error", code: "2", reqMsg: "Otp has been expired." } };
  assert.deepEqual(await laravel.checkAccessCode({ adminId: 1, code: "123456", otpId: "812" }), { result: "expired" });
  answer = { ok: true, httpStatus: 200, body: { result: "error", code: "0", reqMsg: "Otp not found." } };
  assert.deepEqual(await laravel.checkAccessCode({ adminId: 1, code: "000000", otpId: "812" }), { result: "wrong" });
  answer = { ok: true, httpStatus: 200, body: { result: "success", code: "1", token: "" } };
  assert.equal((await laravel.checkAccessCode({ adminId: 1, code: "123456", otpId: "812" })).result, "unavailable", "a success without a token is not one");
});

test("resendAccessCode: a new code id, or why not (old code expired, not found, not sent)", async () => {
  answer = { ok: true, httpStatus: 200, body: { status: "1", message: "success", otpId: 813 } };
  assert.deepEqual(await laravel.resendAccessCode({ adminId: 1, otpId: "812" }), { result: "sent", otpId: "813" });
  assert.deepEqual(calls[0], { path: "/api/reSendProfileAccess", fields: { userid: "1", accessotpId: "812" } });
  answer = { ok: true, httpStatus: 200, body: { status: "0", message: "expire", otpId: "" } };
  assert.deepEqual(await laravel.resendAccessCode({ adminId: 1, otpId: "812" }), { result: "expired" });
  answer = { ok: true, httpStatus: 200, body: { status: "3", message: "Not found", otpId: "" } };
  assert.deepEqual(await laravel.resendAccessCode({ adminId: 1, otpId: "812" }), { result: "expired" });
  answer = { ok: true, httpStatus: 200, body: { status: "0", message: "We could not send the access code.", otpId: "" } };
  assert.deepEqual(await laravel.resendAccessCode({ adminId: 1, otpId: "812" }), { result: "not_sent", message: "We could not send the access code." });
});

/* ---------------- updateUserProfile ---------------- */

test("updateUserProfile always sends all four fields (Laravel overwrites each one) and never a password", async () => {
  answer = { ok: true, httpStatus: 200, body: { status: "1", message: "Profile updated" } };
  const got = await laravel.updateUserProfile({ adminId: 1, token: "ENC-TOKEN", customerId: 42, firstname: "Sam", lastname: "Smith", mobile: "0412345678", gender: "Female" });
  assert.deepEqual(got, { result: "saved" });
  assert.deepEqual(calls[0], {
    path: "/api/updateUserProfile",
    fields: { userid: "42", adminuserid: "1", token: "ENC-TOKEN", firstname: "Sam", lastname: "Smith", mobile: "0412345678", gender: "Female", password: "" },
  });
  answer = { ok: true, httpStatus: 200, body: { status: "0", result: "token", message: "Token not found." } };
  assert.deepEqual(await laravel.updateUserProfile({ adminId: 1, token: "OLD", customerId: 42, firstname: "", lastname: "", mobile: "", gender: "" }), { result: "access_expired" });
});

/* ---------------- sendEmail by user id ---------------- */

test("sendEmail with a user id: Laravel looks the real address up itself - no address is sent", async () => {
  answer = { ok: true, httpStatus: 200, body: { status: "1" } };
  assert.deepEqual(await laravel.sendEmail({ userId: 42, subject: "Hi", html: "<p>x</p>" }), { sent: true });
  assert.equal(calls[0].fields.userid, "42");
  assert.equal(calls[0].fields.to, "[]");
});
