// Real email, mobile, surname, gender and bank details through the encryption service's API -
// the calls old myAdmin makes (owner, 26 Nov 2026: "jesa old me data aata tha encryption ka
// wese hi"). No Laravel database, no AES key. Laravel is a fake here: nothing leaves the test.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const laravel = require("../src/services/laravel.service");
const guard = require("../src/services/send-guard.service");
const access = require("../src/services/identity-access.service");
const requestContext = require("../src/helpers/request-context.helper");
const { identity, encryptedLength } = require("../src/services/identity.service");
const fakeDb = require("./_fake-db");

const ADMIN = { adminId: 1, authId: 55 };
const PEOPLE = {
  42: { lastname: "Smith", email: "sam@example.test", mobile: "0412345678", gender: "Female" },
  43: { lastname: "Nguyen", email: "tom@example.test", mobile: "0498765432", gender: "Male" },
};
let calls;
let laravelSays;
let db;
const keep = { post: laravel.client.postForm, blocked: guard.isBlocked, url: process.env.LARAVEL_BASE_URL };
const reply = (body) => ({ ok: true, httpStatus: 200, body });

beforeEach(() => {
  access._reset();
  calls = [];
  laravelSays = {};
  guard.isBlocked = () => false; // the client below is a fake: nothing can leave
  db = fakeDb.install({ User: [{ id: 42, firstname: "Sam" }, { id: 43, firstname: "Tom" }] });
  laravel.client.postForm = async (path, f) => {
    calls.push({ path, fields: { ...f } });
    if (laravelSays[path]) return laravelSays[path](f);
    if (path === "/api/getUserData") {
      const person = PEOPLE[f.otheruserid];
      if (!person) return reply({ status: "0", message: "User not found" });
      if (f.isBankAccess === "1") return reply({ status: "1", verified: "1", data: { account_holder_name: "S Smith", bank_name: "CBA", bsb_code: "062000", account_number: `1234${f.bankId}`, ...person } });
      return reply({ status: "1", verified: "1", otpId: "", data: { ...person, id: f.otheruserid } });
    }
    if (path === "/api/searchuser") {
      const t = String(f.searchtext);
      const ids = Object.entries(PEOPLE).filter(([, p]) => p.email === t || p.mobile === t || p.lastname === t).map(([id]) => id);
      return reply({ status: "1", users: ids.join(",") });
    }
    if (path === "/api/updateUserProfile") return reply({ status: "1", message: "Profile updated" });
    return { ok: false, reason: "network" };
  };
});
afterEach(() => {
  db.restore();
  access._reset();
  laravel.client.postForm = keep.post;
  guard.isBlocked = keep.blocked;
  process.env.LARAVEL_BASE_URL = keep.url;
});

const signedIn = (fn) => requestContext.run(ADMIN, fn);
const unlocked = (fn) => {
  access.grant(ADMIN.authId, { adminId: ADMIN.adminId, token: "ENC-TOKEN" });
  return signedIn(fn);
};

test("without an access code nothing real is read - and nothing is asked of Laravel", async () => {
  assert.deepEqual(await identity.lookup([42]), { ok: false, reason: "locked" }, "outside a signed-in request");
  assert.deepEqual(await signedIn(() => identity.lookup([42])), { ok: false, reason: "locked" }, "signed in, no code");
  assert.deepEqual(await signedIn(() => identity.bankDetails(42, [7])), { ok: false, reason: "locked" });
  assert.equal(calls.length, 0);
});

test("with the code: one getUserData per person, as the ADMIN with this session's token, and the window moves on", async () => {
  const got = await unlocked(() => identity.lookup([42, 43, 42]));
  assert.equal(got.ok, true);
  assert.deepEqual(got.byId.get(42), { email: "sam@example.test", lastname: "Smith", mobile: "0412345678", gender: "Female", unreadable: false });
  assert.deepEqual(calls.map((c) => [c.fields.userid, c.fields.otheruserid, c.fields.token]), [["1", "42", "ENC-TOKEN"], ["1", "43", "ENC-TOKEN"]], "each person once");
  assert.ok(access.state(ADMIN.authId).expires_in_seconds > 28 * 60);
});

test("a person Laravel does not know is simply missing; Laravel down makes the read unavailable", async () => {
  const missing = await unlocked(() => identity.lookup([999]));
  assert.equal(missing.ok, true);
  assert.equal(missing.byId.has(999), false);
  laravelSays["/api/getUserData"] = () => ({ ok: false, reason: "timeout" });
  assert.equal((await unlocked(() => identity.lookup([42]))).ok, false);
});

test("a token Laravel no longer accepts ends the window at once - one call, so at most one code email, never one per person", async () => {
  laravelSays["/api/getUserData"] = () => reply({ status: "1", verified: "0", otpId: 900, data: {} });
  const got = await unlocked(() => identity.lookup([42, 43]));
  assert.deepEqual(got, { ok: false, reason: "access_ended" });
  assert.equal(calls.length, 1, "it stops after the first answer");
  assert.equal(access.isRevealed(ADMIN.authId), false);
});

test("a list's worth of people at once is refused before any call (lists stay masked)", async () => {
  const many = Array.from({ length: 11 }, (_, i) => 100 + i);
  assert.deepEqual(await unlocked(() => identity.lookup(many)), { ok: false, reason: "too_many" });
  assert.equal(calls.length, 0);
});

test("search: whole values through searchuser, a mobile typed with spaces is found too, no code needed", async () => {
  assert.deepEqual(await identity.search("sam@example.test"), { ok: true, ids: [42], more: false });
  assert.deepEqual((await identity.search("0412 345 678")).ids, [42]);
  assert.deepEqual((await identity.search("Smi")).ids, [], "part of a value finds nothing, as in myAdmin");
  assert.deepEqual(await identity.search("x"), { ok: true, ids: [], more: false });
  laravelSays["/api/searchuser"] = () => ({ ok: false, reason: "network" });
  /* A term not asked for above, because a real answer is remembered for a minute
     (CHANGE - the list search used to ask the encryption service on every page and
     sort of the same search); failures are never remembered - identity-search-speed-qc. */
  assert.equal((await identity.search("other@example.test")).ok, false);
});

test("bank details: one account at a time with the code; the person's own email, mobile and surname are left out", async () => {
  const got = await unlocked(() => identity.bankDetails(42, [7, 8]));
  assert.equal(got.ok, true);
  assert.deepEqual(got.byBankId.get(7), { account_holder_name: "S Smith", bank_name: "CBA", bsb_code: "062000", account_number: "12347" });
  assert.deepEqual(calls.map((c) => [c.fields.otheruserid, c.fields.isBankAccess, c.fields.bankId]), [["42", "1", "7"], ["42", "1", "8"]]);
});

test("write: all four fields go to Laravel (it overwrites each) - the change, plus the current values of the rest - and restore puts them back", async () => {
  const written = await unlocked(() => identity.write(42, { mobile: "0400000000" }));
  assert.equal(written.ok, true);
  const save = calls.find((c) => c.path === "/api/updateUserProfile");
  assert.deepEqual(
    [save.fields.userid, save.fields.adminuserid, save.fields.token, save.fields.firstname, save.fields.lastname, save.fields.mobile, save.fields.gender, save.fields.password],
    ["42", "1", "ENC-TOKEN", "Sam", "Smith", "0400000000", "Female", ""],
  );
  calls = [];
  assert.equal(await unlocked(() => identity.restore(written)), true);
  const back = calls.find((c) => c.path === "/api/updateUserProfile");
  assert.deepEqual([back.fields.firstname, back.fields.lastname, back.fields.mobile, back.fields.gender], ["Sam", "Smith", "0412345678", "Female"]);
});

test("write without the code, or with a token Laravel turned down, saves nothing real", async () => {
  assert.deepEqual(await signedIn(() => identity.write(42, { lastname: "Jones" })), { ok: false, reason: "locked" });
  laravelSays["/api/updateUserProfile"] = () => reply({ status: "0", result: "token", message: "Token not found." });
  const r = await unlocked(() => identity.write(42, { lastname: "Jones" }));
  assert.deepEqual(r, { ok: false, reason: "access_ended" });
  assert.equal(access.isRevealed(ADMIN.authId), false);
});

test("mobileOwners: everyone else with that number, through searchuser - the person themselves is left out", async () => {
  assert.deepEqual(await identity.mobileOwners(["0412345678", "+61412345678"], 99), { ok: true, ids: [42] });
  assert.deepEqual(await identity.mobileOwners(["0412345678"], 42), { ok: true, ids: [] });
});

test("fits: the encrypted length Laravel stores, worked out without any key - equal to real AES-256-CBC + base64 twice", () => {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(16);
  for (const text of ["", "a", "Sam", "x".repeat(15), "x".repeat(16), "x".repeat(47), "x".repeat(48), "Zoë Ångström", "0412345678"]) {
    const c = crypto.createCipheriv("aes-256-cbc", key, iv);
    const once = Buffer.concat([c.update(text, "utf8"), c.final()]).toString("base64");
    assert.equal(encryptedLength(text), Buffer.from(once).toString("base64").length, JSON.stringify(text));
  }
  assert.equal(identity.fits("firstname", "x".repeat(47)), true, "Laravel's firstname is varchar(100)");
  assert.equal(identity.fits("firstname", "x".repeat(48)), false);
});

test("available: only the encryption service's address is needed - no Laravel database, no AES key", () => {
  process.env.LARAVEL_BASE_URL = "http://laravel.test.invalid";
  assert.equal(identity.available(), true);
  process.env.LARAVEL_BASE_URL = "";
  assert.equal(identity.available(), false);
});
