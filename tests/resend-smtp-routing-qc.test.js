// CHANGE-2820 - a code the admin asks for a SECOND time leaves through Laravel's
// second SMTP account, exactly as the app does it (sniff-node CHANGE-2485 /
// BUG-2518): Node sends `resend=1`, and the second account's own sender when it
// has one. A first code never does. Same setting names as the app
// (MAIL_RESEND_FROM / MAIL_RESEND_FROM_NAME), so one .env line serves both.
//
// Nothing is sent: the guard is on under NODE_ENV=test and the Laravel client's
// own HTTP call is replaced.

require("dotenv").config();

const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const laravel = require("../src/services/laravel.service");
const mail = require("../src/services/mail.service");
const guard = require("../src/services/send-guard.service");

const saved = {};
let posts;

beforeEach(() => {
  posts = [];
  saved.postForm = laravel.client.postForm;
  saved.blocked = guard.isBlocked;
  saved.from = process.env.MAIL_RESEND_FROM;
  saved.fromName = process.env.MAIL_RESEND_FROM_NAME;
  saved.mailFromName = process.env.MAIL_FROM_NAME;
  laravel.client.postForm = async (path, payload) => {
    posts.push({ path, payload });
    return { ok: true, body: { success: "1" } };
  };
  /* The switch is a server setting; this test is about which account is used. */
  guard.isBlocked = () => false;
  process.env.MAIL_FROM_NAME = "SniffSpace";
  delete process.env.MAIL_RESEND_FROM;
  delete process.env.MAIL_RESEND_FROM_NAME;
});

afterEach(() => {
  laravel.client.postForm = saved.postForm;
  guard.isBlocked = saved.blocked;
  for (const [key, value] of [["MAIL_RESEND_FROM", saved.from], ["MAIL_RESEND_FROM_NAME", saved.fromName], ["MAIL_FROM_NAME", saved.mailFromName]]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const last = () => posts.at(-1).payload;

test("a first code goes through the normal account", async () => {
  await mail.sendAdminSignInCode({ to: "admin@example.test", code: "123456", userId: 1, expiresInSeconds: 90 });
  assert.equal(posts.at(-1).path, "/api/sendEmail");
  assert.equal(last().resend, "", "an empty flag is what Laravel reads as 'the default account'");
  assert.equal(last().resend_from, undefined);
});

test("a resent code asks Laravel for the second account", async () => {
  await mail.sendAdminSignInCode({ to: "admin@example.test", code: "123456", userId: 1, expiresInSeconds: 90, resend: true });
  assert.equal(last().resend, "1");
});

test("the access code follows the same rule, both ways", async () => {
  await mail.sendAdminIdentityAccessCode({ to: "admin@example.test", code: "123456", userId: 1, expiresInSeconds: 90 });
  assert.equal(last().resend, "");
  await mail.sendAdminIdentityAccessCode({ to: "admin@example.test", code: "654321", userId: 1, expiresInSeconds: 90, resend: true });
  assert.equal(last().resend, "1");
});

test("with the second account's own sender on file, a resend carries it - and a first send never does", async () => {
  process.env.MAIL_RESEND_FROM = "codes@sniffspace.com.au";
  process.env.MAIL_RESEND_FROM_NAME = "SniffSpace codes";

  await mail.sendAdminIdentityAccessCode({ to: "admin@example.test", code: "111111", userId: 1, expiresInSeconds: 90 });
  assert.equal(last().resend_from, undefined, "a first send keeps the normal sender");

  await mail.sendAdminIdentityAccessCode({ to: "admin@example.test", code: "222222", userId: 1, expiresInSeconds: 90, resend: true });
  assert.equal(last().resend_from, "codes@sniffspace.com.au");
  assert.equal(last().resend_from_name, "SniffSpace codes");
});

test("without its own name the second account borrows the normal one", async () => {
  process.env.MAIL_RESEND_FROM = "codes@sniffspace.com.au";
  await mail.sendAdminSignInCode({ to: "admin@example.test", code: "333333", userId: 1, expiresInSeconds: 90, resend: true });
  assert.equal(last().resend_from_name, "SniffSpace");
});

test("a sender that is not one bare address is ignored - the mail keeps the normal sender", async () => {
  for (const value of ["SniffSpace <codes@sniffspace.com.au>", "a@b.test, c@d.test", "not-an-address", "  ", "co***@s*****.com.au", "deleted-user-42@sniffspace.invalid"]) {
    process.env.MAIL_RESEND_FROM = value;
    await mail.sendAdminSignInCode({ to: "admin@example.test", code: "444444", userId: 1, expiresInSeconds: 90, resend: true });
    assert.equal(last().resend, "1", `${value}: still the second account`);
    assert.equal(last().resend_from, undefined, `${value}: but not this sender`);
  }
});

test("only a real resend reaches the second account - no truthy value stands in for it", async () => {
  for (const value of [false, undefined, null, 0, "", "1", "true", 1]) {
    posts = [];
    await mail.sendAdminSignInCode({ to: "admin@example.test", code: "555555", userId: 1, expiresInSeconds: 90, resend: value });
    assert.equal(last().resend, value === true ? "1" : "", `resend ${JSON.stringify(value)}`);
  }
});

test("the switch still wins: nothing is sent at all while it is on", async () => {
  guard.isBlocked = () => true;
  const result = await mail.sendAdminIdentityAccessCode({ to: "admin@example.test", code: "666666", userId: 1, expiresInSeconds: 90, resend: true });
  assert.deepEqual(result, { sent: false, blocked: true });
  assert.equal(posts.length, 0, "not even a request leaves");
});

test("every other admin email is unchanged: no flag, no second account", async () => {
  await laravel.sendEmail({ to: "someone@example.test", subject: "A report", html: "<p>Hello</p>" });
  assert.equal(last().resend, "");
  assert.equal(last().resend_from, undefined);
});
