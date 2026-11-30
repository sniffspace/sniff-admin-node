// The identity search behind every list's search box (owner, 27 Nov 2026: the admin's space
// search was slow). It used to ask the encryption service once per spelling, one after the
// other, on EVERY list request - including each page, sort and filter change of the same
// search. The spellings are now asked together, one term is only in flight once, and a real
// answer is remembered briefly. Laravel is stubbed; no call leaves the machine.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const laravel = require("../src/services/laravel.service");
const { identity } = require("../src/services/identity.service");

let asked;
let answer;
const keepSearch = laravel.searchUsers;
const keepBase = process.env.LARAVEL_BASE_URL;

beforeEach(() => {
  process.env.LARAVEL_BASE_URL = "http://laravel.test.invalid";
  asked = [];
  answer = async () => ({ ok: true, ids: [9] });
  laravel.searchUsers = async (value) => {
    asked.push({ value, at: Date.now(), order: asked.length });
    return answer(value);
  };
  identity.forgetSearches();
});
afterEach(() => {
  laravel.searchUsers = keepSearch;
  if (keepBase === undefined) delete process.env.LARAVEL_BASE_URL;
  else process.env.LARAVEL_BASE_URL = keepBase;
  identity.forgetSearches();
});

test("the same term is asked for once, however many times a list asks: paging a search costs no more calls", async () => {
  const first = await identity.search("hill");
  assert.deepEqual(first, { ok: true, ids: [9], more: false });
  assert.equal(asked.length, 1);

  /* Page 2, then a sort click, then a filter change - all the same search. */
  for (let i = 0; i < 5; i += 1) await identity.search("hill");
  assert.equal(asked.length, 1, "still one call to the encryption service");
});

test("the remembered answer is a copy: a caller cannot change what the next one gets", async () => {
  const a = await identity.search("hill");
  a.ids.push(999);
  const b = await identity.search("hill");
  assert.deepEqual(b.ids, [9], "the cache was not altered by the first caller");
});

test("a term's spellings are asked TOGETHER, not one after another", async () => {
  let inFlight = 0;
  let most = 0;
  answer = async () => {
    inFlight += 1;
    most = Math.max(most, inFlight);
    await new Promise((r) => setTimeout(r, 15));
    inFlight -= 1;
    return { ok: true, ids: [] };
  };
  const r = await identity.search("0412 345 678");
  assert.equal(r.ok, true);
  assert.ok(asked.length >= 2, `a mobile has several spellings, asked ${asked.length}`);
  assert.equal(most, asked.length, "every spelling was in flight at the same time");
});

test("two searches for the same term at the same moment share one set of calls", async () => {
  answer = async () => {
    await new Promise((r) => setTimeout(r, 15));
    return { ok: true, ids: [4] };
  };
  const [a, b] = await Promise.all([identity.search("bondi"), identity.search("bondi")]);
  assert.deepEqual(a.ids, [4]);
  assert.deepEqual(b.ids, [4]);
  assert.equal(asked.length, 1, "the second one waited for the first instead of asking again");
});

test("exact encrypted spellings have distinct cache entries", async () => {
  await identity.search("Hill");
  await identity.search("hill");
  await identity.search("HILL");
  assert.equal(asked.length, 3);
});

test("a service that was down is asked again next time - a failure is never remembered", async () => {
  answer = async () => ({ ok: false, reason: "socket_hang_up" });
  const bad = await identity.search("hill");
  assert.deepEqual(bad, { ok: false, reason: "socket_hang_up" });

  answer = async () => ({ ok: true, ids: [7] });
  const good = await identity.search("hill");
  assert.deepEqual(good.ids, [7], "asked again and answered from the service, not from a remembered failure");
  assert.equal(asked.length, 2);
});

test("one failed spelling fails the whole answer, so a partial match is never shown as complete", async () => {
  answer = async (value) => (value === "0412345678" ? { ok: false, reason: "timeout" } : { ok: true, ids: [1] });
  const r = await identity.search("0412 345 678");
  assert.equal(r.ok, false);
  assert.equal(r.reason, "timeout");
});

test("a short term never reaches the service, and nothing is asked when it is not configured", async () => {
  assert.deepEqual(await identity.search("h"), { ok: true, ids: [], more: false });
  assert.deepEqual(await identity.search("  "), { ok: true, ids: [], more: false });
  assert.equal(asked.length, 0);

  delete process.env.LARAVEL_BASE_URL;
  assert.deepEqual(await identity.search("hill"), { ok: false, reason: "not_configured" });
  assert.equal(asked.length, 0);
});

test("surrounding spaces are the same term", async () => {
  await identity.search("hill");
  await identity.search("  hill  ");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].value, "hill", "the trimmed term is what the service is asked for");
});
