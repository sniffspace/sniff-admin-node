// Owner, 4 Dec 2026: "Real details are shown" now holds OUTSIDE a record's page too - lists and the filters'
// pickers show real details instead of the masked copies until the access window ends - and "the response must come
// in milliseconds". The encryption service has no batch read: one getUserData per person (~125 ms each on live, and
// each rewrites a token row in a table without an index, so reads at once queue on its lock). identity.forList is the
// list's read: a person read in this window is kept for this session and never asked for again; a list waits only a
// moment for the people it has not seen and answers with the rest still pending; reads run a few at a time, the first
// of a token alone; the first failure stops them. The encryption service is stubbed; NODE_ENV=test blocks every send.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const laravel = require("../src/services/laravel.service");
const access = require("../src/services/identity-access.service");
const requestContext = require("../src/helpers/request-context.helper");
const { identity } = require("../src/services/identity.service");

const saved = {};
let calls;
let running;
let most;
let answer;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  access._reset();
  identity._forgetAll();
  Object.assign(saved, { getUserData: laravel.getUserData, updateUserProfile: laravel.updateUserProfile, base: process.env.LARAVEL_BASE_URL });
  process.env.LARAVEL_BASE_URL = "http://encryption.test";
  calls = [];
  running = 0;
  most = 0;
  /* The encryption service as it answers a valid token: 40 ms a person. */
  answer = async ({ customerId }) => ({ result: "verified", data: { email: `p${customerId}@example.test`, lastname: `Real${customerId}`, mobile: "0400000000", gender: "female" } });
  laravel.getUserData = async (args) => {
    calls.push({ ...args, at: Date.now() });
    running += 1;
    most = Math.max(most, running);
    await pause(40);
    running -= 1;
    return answer(args);
  };
});
afterEach(() => {
  laravel.getUserData = saved.getUserData;
  laravel.updateUserProfile = saved.updateUserProfile;
  if (saved.base === undefined) delete process.env.LARAVEL_BASE_URL;
  else process.env.LARAVEL_BASE_URL = saved.base;
  access._reset();
  identity._forgetAll();
});

/**
 * Runs fn as a signed-in admin session, unlocked with its access code when a token is given.
 *
 * @param {number} authId - The signed-in session.
 * @param {string|null} token - The session's Laravel access token; null for a session without the code.
 * @param {Function} fn - The work to run inside the request.
 * @returns {Promise<unknown>} What fn returns.
 */
const as = (authId, token, fn) => {
  if (token) access.grant(authId, { adminId: 7, token });
  return requestContext.run({ adminId: 7, authId }, fn);
};
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

test("a list answers within its short wait even when the service is slow; the rest are pending, and a second look is instant", async () => {
  const people = range(101, 120);
  const started = Date.now();
  const first = await as(1, "T1", () => identity.forList(people, { waitMs: 100 }));
  const took = Date.now() - started;
  assert.equal(first.ok, true);
  assert.ok(took < 400, `answered in ${took} ms`);
  assert.ok(first.byId.size >= 1 && first.byId.size < 20, `${first.byId.size} read in time`);
  assert.equal(first.byId.size + first.pending.size, 20, "every person is either read or pending");
  for (const id of first.pending) assert.equal(first.byId.has(id), false);
  /* The reads carry on after the answer; the list asks again a moment later. */
  const done = await as(1, "T1", () => identity.forList(people, { waitMs: 5000 }));
  assert.equal(done.pending.size, 0);
  assert.equal(done.byId.get(105).lastname, "Real105");
  const before = calls.length;
  const again = Date.now();
  const cached = await as(1, "T1", () => identity.forList(people, { waitMs: 100 }));
  assert.ok(Date.now() - again < 30, "a list already read answers in milliseconds");
  assert.equal(cached.byId.size, 20);
  assert.equal(calls.length, before, "nobody is read twice in one window");
  assert.equal(calls.length, 20);
});

test("the first read of a token runs alone, then never more than three at once", async () => {
  await as(1, "T1", () => identity.forList(range(1, 12), { waitMs: 5000 }));
  assert.equal(calls.length, 12);
  assert.ok(calls[1].at - calls[0].at >= 35, "the second read waits for the first to succeed");
  assert.ok(most <= 3, `${most} at once`);
  assert.ok(most >= 2, "after the first, reads overlap");
});

test("a token the service no longer takes stops at its first answer: one emailed code, never one per person", async () => {
  answer = async () => ({ result: "code_sent", otpId: "x" });
  const r = await as(1, "T1", () => identity.forList(range(1, 30), { waitMs: 5000 }));
  assert.equal(calls.length, 1);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "access_ended");
  assert.equal(access.isRevealed(1), false, "the window is closed");
  await pause(100);
  assert.equal(calls.length, 1, "nothing queued behind it runs");
});

test("a service that fails stops this round; the next list tries again, one read first", async () => {
  let fail = true;
  answer = async ({ customerId }) => (fail ? { result: "unavailable", reason: "timeout" } : { result: "verified", data: { email: "", lastname: `Real${customerId}`, mobile: "", gender: "" } });
  const r = await as(1, "T1", () => identity.forList(range(1, 9), { waitMs: 5000 }));
  assert.equal(r.ok, false);
  assert.equal(r.reason, "timeout");
  assert.equal(calls.length, 1);
  fail = false;
  const next = await as(1, "T1", () => identity.forList(range(1, 9), { waitMs: 5000 }));
  assert.equal(next.ok, true);
  assert.equal(next.byId.size, 9);
});

test("a session without the code reads nothing, and another session never sees what this one read", async () => {
  const locked = await as(2, null, () => identity.forList([1, 2], { waitMs: 100 }));
  assert.deepEqual([locked.ok, locked.reason, calls.length], [false, "locked", 0]);
  await as(1, "T1", () => identity.forList([1, 2], { waitMs: 5000 }));
  assert.equal(calls.length, 2);
  const other = await as(3, "T3", () => identity.forList([1, 2], { waitMs: 5000 }));
  assert.equal(other.byId.size, 2);
  assert.equal(calls.length, 4, "session 3 reads with its own token");
  assert.deepEqual(calls.slice(2).map((c) => c.token), ["T3", "T3"]);
});

test("the window ending forgets what was read in it: Hide again, a new code, or the clock", async () => {
  await as(1, "T1", () => identity.forList([1], { waitMs: 5000 }));
  access.revoke(1);
  const after = await as(1, null, () => identity.forList([1], { waitMs: 100 }));
  assert.deepEqual([after.ok, after.reason], [false, "locked"]);
  await as(1, "T1-NEW", () => identity.forList([1], { waitMs: 5000 }));
  assert.equal(calls.length, 2, "a new code reads again");
  assert.equal(calls[1].token, "T1-NEW");
});

test("a record page's fresh read refreshes the list's copy, and an edit forgets the person in every session", async () => {
  await as(1, "T1", () => identity.forList([5], { waitMs: 5000 }));
  await as(3, "T3", () => identity.forList([5], { waitMs: 5000 }));
  answer = async () => ({ result: "verified", data: { email: "new@example.test", lastname: "Newname", mobile: "0411111111", gender: "male" } });
  const page = await as(1, "T1", () => identity.lookup([5]));
  assert.equal(page.byId.get(5).lastname, "Newname");
  const list = await as(1, "T1", () => identity.forList([5], { waitMs: 100 }));
  assert.equal(list.byId.get(5).lastname, "Newname");
  assert.equal(calls.length, 3, "the record read refreshed the copy - the list asked nothing");
  laravel.updateUserProfile = async () => ({ result: "saved" });
  /* The edit reads the first name from dtm_user: the project's fake database stands in for it. */
  const db = require("./_fake-db").install({ User: [{ id: 5, firstname: "Fiona" }] });
  let saved;
  try {
    saved = await as(1, "T1", () => identity.write(5, { lastname: "Edited" }));
  } finally {
    db.restore();
  }
  assert.equal(saved.ok, true);
  const before = calls.length;
  await as(3, "T3", () => identity.forList([5], { waitMs: 5000 }));
  assert.equal(calls.length, before + 1, "the other session reads the edited person again");
});

test("a person the service does not know is remembered as unknown, not asked for again", async () => {
  answer = async ({ customerId }) => (customerId === 404 ? { result: "not_found" } : { result: "verified", data: { email: "", lastname: "Known", mobile: "", gender: "" } });
  const r = await as(1, "T1", () => identity.forList([404, 405], { waitMs: 5000 }));
  assert.equal(r.ok, true);
  assert.equal(r.byId.has(404), false);
  assert.equal(r.pending.has(404), false, "unknown is an answer, not pending");
  await as(1, "T1", () => identity.forList([404], { waitMs: 100 }));
  assert.equal(calls.length, 2);
});
