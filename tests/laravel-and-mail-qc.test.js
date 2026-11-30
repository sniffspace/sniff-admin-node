// The two doors to the outside: the Laravel client (request shape + every
// failure shape) and the send guard in front of the sign-in code email.
// global fetch is replaced; nothing leaves the process.
const { test, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");

const laravel = require("../src/services/laravel.service");
const guard = require("../src/services/send-guard.service");
const mail = require("../src/services/mail.service");

const realFetch = global.fetch;
let calls;
const respond = (status, body, { raw = false } = {}) =>
  new Response(raw ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  calls = [];
});
afterEach(() => {
  global.fetch = realFetch;
  mock.restoreAll();
  process.env.NODE_ENV = "test";
  process.env.LARAVEL_BASE_URL = "http://laravel.test.invalid";
  delete process.env.SNIFFSPACE_BLOCK_ALL_SENDS;
  process.env.SNIFFSPACE_BLOCK_ALL_SENDS = "1";
});

const stubFetch = (answer) => {
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), init, form: Object.fromEntries(new URLSearchParams(String(init.body))) });
    return typeof answer === "function" ? answer() : answer;
  };
};

test("checkEmailPassword posts the old admin's exact form to <LARAVEL_BASE_URL>/api/checkEmailPassword", async () => {
  process.env.LARAVEL_BASE_URL = "http://laravel.test.invalid/";
  stubFetch(respond(200, { status: 1, userData: [{ id: "17475", email: "a@b.c", lastname: "Ln" }], token: "t", message: "success" }));
  const out = await laravel.checkEmailPassword("a@b.c", "p&ss=word");
  assert.deepEqual(out, { result: "valid", user: { id: 17475, email: "a@b.c", lastname: "Ln" } });
  assert.equal(calls[0].url, "http://laravel.test.invalid/api/checkEmailPassword", "trailing slash in the env value is tolerated");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.deepEqual(calls[0].form, { loginEmail: "a@b.c", loginPass: "p&ss=word" }, "special characters survive the form encoding");
});

test("checkEmailPassword: every failure shape becomes 'invalid' or 'unavailable', never a throw and never a sign-in", async () => {
  stubFetch(respond(200, { status: 0, userData: [], token: "", message: "Invalid email or password" }));
  assert.deepEqual(await laravel.checkEmailPassword("a@b.c", "x"), { result: "invalid" });

  stubFetch(respond(200, { status: "1", userData: [{ email: "a@b.c" }] }));
  assert.equal((await laravel.checkEmailPassword("a@b.c", "x")).result, "unavailable", "a success without an id is not trusted");

  stubFetch(respond(500, { status: "0", token: "", message: "SQLSTATE[HY000]" }));
  assert.equal((await laravel.checkEmailPassword("a@b.c", "x")).result, "unavailable");

  stubFetch(respond(200, "<html>oops</html>", { raw: true }));
  assert.deepEqual(await laravel.checkEmailPassword("a@b.c", "x"), { result: "unavailable", reason: "unreadable" });

  global.fetch = async () => { throw new TypeError("fetch failed"); };
  assert.deepEqual(await laravel.checkEmailPassword("a@b.c", "x"), { result: "unavailable", reason: "network" });

  global.fetch = async () => { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; };
  assert.deepEqual(await laravel.checkEmailPassword("a@b.c", "x"), { result: "unavailable", reason: "timeout" });

  process.env.LARAVEL_BASE_URL = "";
  assert.deepEqual(await laravel.checkEmailPassword("a@b.c", "x"), { result: "unavailable", reason: "not_configured" });
});

test("sendEmail posts the app's own /api/sendEmail form, sender from MAIL_FROM", async () => {
  process.env.MAIL_FROM_NAME = "SniffSpace Admin";
  stubFetch(respond(200, { status: "1", message: "sent" }));
  assert.deepEqual(await laravel.sendEmail({ to: "a@b.c", subject: "S", html: "<p>x</p>" }), { sent: true });
  const f = calls[0].form;
  assert.equal(calls[0].url, "http://laravel.test.invalid/api/sendEmail");
  assert.equal(f.to, '["a@b.c"]');
  assert.equal(f.from, "noreply@sniffspace.test");
  assert.equal(f.from_name, "SniffSpace Admin");
  assert.equal(f.subject, "S");
  assert.equal(f.fileData, "<p>x</p>");
  assert.equal(f.cc, "[]");
  assert.equal(f.bcc, "[]");

  stubFetch(respond(500, { status: "0", message: "SMTP down" }));
  assert.deepEqual(await laravel.sendEmail({ to: "a@b.c", subject: "S", html: "x" }), { sent: false, reason: "laravel_refused" });
  delete process.env.MAIL_FROM_NAME;
});

test("send guard: a test run is ALWAYS blocked; otherwise the switch decides and defaults to blocked", () => {
  process.env.NODE_ENV = "test";
  process.env.SNIFFSPACE_BLOCK_ALL_SENDS = "0";
  assert.equal(guard.isBlocked(), true, "a test run cannot be talked into sending");

  process.env.NODE_ENV = "production";
  process.env.SNIFFSPACE_BLOCK_ALL_SENDS = "0";
  assert.equal(guard.isBlocked(), false);
  process.env.SNIFFSPACE_BLOCK_ALL_SENDS = "1";
  assert.equal(guard.isBlocked(), true);
  delete process.env.SNIFFSPACE_BLOCK_ALL_SENDS;
  assert.equal(guard.isBlocked(), true, "unset means blocked - the safe default");
});

test("sign-in code email: blocked in development prints the code locally and calls nobody; production sends through Laravel", async () => {
  const sendSpy = mock.method(laravel, "sendEmail", async () => ({ sent: true }));
  const warn = mock.method(console, "warn", () => {});

  process.env.NODE_ENV = "development";
  process.env.SNIFFSPACE_BLOCK_ALL_SENDS = "1";
  assert.deepEqual(await mail.sendAdminSignInCode({ to: "a@b.c", code: "123456", userId: 9, expiresInSeconds: 90 }), { sent: false, blocked: true });
  assert.equal(sendSpy.mock.callCount(), 0);
  assert.match(String(warn.mock.calls[0].arguments[0]), /user 9: 123456/);

  process.env.NODE_ENV = "production";
  assert.deepEqual(await mail.sendAdminSignInCode({ to: "a@b.c", code: "654321", userId: 9, expiresInSeconds: 90 }), { sent: false, blocked: true });
  assert.equal(String(warn.mock.calls[1].arguments[0]).includes("654321"), false, "production never prints a code");

  process.env.SNIFFSPACE_BLOCK_ALL_SENDS = "0";
  await mail.sendAdminSignInCode({ to: "a@b.c", code: "111222", userId: 9, expiresInSeconds: 90 });
  assert.equal(sendSpy.mock.callCount(), 1);
  const msg = sendSpy.mock.calls[0].arguments[0];
  assert.equal(msg.to, "a@b.c");
  assert.equal(msg.subject, "Your SniffSpace Admin sign-in code");
  assert.match(msg.html, /111222/);
  assert.match(msg.html, /expires in 90 seconds/);
});

test("the code email escapes what it prints", () => {
  assert.match(mail.otpEmailHtml("<b>", "90 seconds"), /&lt;b&gt;/);
  assert.equal(mail.describeDuration(90), "90 seconds");
  assert.equal(mail.describeDuration(600), "10 minutes");
});
