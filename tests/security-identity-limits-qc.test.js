// Security check (Burp-style review, 22 Dec 2026): the access code that unlocks real customer
// details must not be guessable or floodable by someone who holds only a stolen session token.
//   - asking for a NEW code ("start") is limited per session, so the 5-tries-per-code limit cannot
//     be reset by simply starting again, and the admin's inbox cannot be flooded;
//   - an old challenge cannot be replayed to ask for more than the 3 allowed resends.
// Laravel is the fake below: nothing leaves this test.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const laravel = require("../src/services/laravel.service");
const guard = require("../src/services/send-guard.service");
const log = require("../src/helpers/log.helper");
const access = require("../src/services/identity-access.service");
const helper = require("../src/modules/identity/identity.helper");

const ADMIN = { id: 1641, authId: 55, user: { id: 1641, firstname: "Admin", lastname: "E****", email: "ad***@ex***.test" } };
const OTHER_SESSION = { ...ADMIN, authId: 56 };

let fake;
let calls;
let offset;
const realPost = laravel.client.postForm;
const realBlocked = guard.isBlocked;
const realWrite = log.writeActivity;
const realNow = Date.now;
const later = (seconds) => {
  offset += seconds * 1000;
};
const reply = (body) => ({ ok: true, httpStatus: 200, body });

/* getUserData with no token mails a fresh code; reSendProfileAccess mails another while the last is valid. */
const fakeLaravel = async (path, f) => {
  calls.push({ path, fields: { ...f } });
  const sendCode = () => {
    const id = String((fake.nextOtp += 1));
    fake.otps.set(id, { code: String(100000 + Number(id)), until: Date.now() + 90 * 1000 });
    fake.mails += 1;
    return id;
  };
  if (path === "/api/getUserData") {
    return reply({ status: "1", message: "Profile not verified", verified: "0", otpId: Number(sendCode()), data: { lastname: "", email: "", mobile: "", gender: "" } });
  }
  if (path === "/api/reSendProfileAccess") {
    const o = fake.otps.get(String(f.accessotpId));
    if (!o || Date.now() > o.until) return reply({ status: "0", message: "expire", otpId: "" });
    return reply({ status: "1", message: "success", otpId: Number(sendCode()) });
  }
  if (path === "/api/checkAccessCode") return reply({ result: "error", code: "0", reqMsg: "Otp not found." });
  return { ok: false, reason: "network" };
};

beforeEach(() => {
  access._reset();
  helper._reset();
  fake = { otps: new Map(), nextOtp: 800, mails: 0 };
  calls = [];
  offset = 0;
  Date.now = () => realNow() + offset;
  laravel.client.postForm = fakeLaravel;
  guard.isBlocked = () => false;
  log.writeActivity = async () => true;
});

afterEach(() => {
  access._reset();
  helper._reset();
  Date.now = realNow;
  laravel.client.postForm = realPost;
  guard.isBlocked = realBlocked;
  log.writeActivity = realWrite;
});

test("asking for a new access code is limited per session: the sixth ask in ten minutes is refused and nothing is mailed", async () => {
  for (let i = 0; i < 5; i += 1) {
    const started = await helper.start(ADMIN);
    assert.equal(started.status, "1", `ask ${i + 1} is allowed`);
    later(1);
  }
  assert.equal(fake.mails, 5);
  const refused = await helper.start(ADMIN);
  assert.equal(refused.status, "0");
  assert.equal(refused.code, 429);
  assert.equal(refused.type, "code_request_limit");
  assert.equal(fake.mails, 5, "the refused ask reached nobody");
  assert.equal(calls.filter((c) => c.path === "/api/getUserData").length, 5, "the encryption service was not asked a sixth time");
});

test("the limit is per session and ends after ten minutes", async () => {
  for (let i = 0; i < 5; i += 1) await helper.start(ADMIN);
  assert.equal((await helper.start(OTHER_SESSION)).status, "1", "another session of the same admin has its own allowance");
  later(10 * 60 + 1);
  assert.equal((await helper.start(ADMIN)).status, "1", "after ten minutes the session may ask again");
});

test("an old challenge cannot be replayed to get more than three resends", async () => {
  const started = await helper.start(ADMIN);
  const original = started.data.challenge_id;
  let replays = 0;
  for (let i = 0; i < 6; i += 1) {
    later(31); // past the 30-second wait each time
    const again = await helper.resend({ challenge_id: original }, ADMIN);
    if (again.status === "1") replays += 1;
    else assert.equal(again.type, "resend_limit");
  }
  assert.equal(replays, 3, "three resends, however the challenge is replayed");
  assert.equal(fake.mails, 1 + 3);
});

test("an honest admin still gets three resends by using the newest challenge each time", async () => {
  let challenge = (await helper.start(ADMIN)).data.challenge_id;
  for (let i = 0; i < 3; i += 1) {
    later(31);
    const next = await helper.resend({ challenge_id: challenge }, ADMIN);
    assert.equal(next.status, "1", `resend ${i + 1}`);
    challenge = next.data.challenge_id;
  }
  later(31);
  const fourth = await helper.resend({ challenge_id: challenge }, ADMIN);
  assert.equal(fourth.type, "resend_limit");
});
