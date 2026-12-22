// Customers QC: the list's filters and validation, Laravel search (and its
// failure), sorting safety, the record, and the switches. The SQL is stubbed
// here; its counts were proven on the live copy with independent SQL and the
// switches on a throwaway copy of staging (CHANGE log 2026-10-24).
const { sequelize } = require("../src/bootstrap/database");
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const { queries, buildWhere, utc } = require("../src/modules/customers/customers.queries");
const { identity } = require("../src/services/identity.service");
const fakeDb = require("./_fake-db");
const { unlock: unlockIdentityAccess, access: identityAccessStore } = require("./_identity-access");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 7, name: "Operator", access_level: "admin", access_type: "selected" },
];
const ACTIONS = [
  { id: 120, module_key: "mod_user", action: "customer_list" },
  { id: 256, module_key: "mod_user", action: "customer_view" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });

const CUSTOMER = {
  id: 501,
  firstname: "Sarah",
  lastname: "O****",
  email: "sa***@g****.com",
  mobile: "04********",
  state: "WA",
  account_type: "both",
  user_type: "2",
  sso: "3",
  active: "1",
  is_deleted: "0",
  deletion_permanent_at: null,
  mobileverification: "1",
  emailverification: "1",
  idverification: "0",
  isgreenidverified: "1",
  is_2fa_enable: "1",
  profile_completed: 1,
  newsletter_subscribe: 1,
  created_date: "2026-09-02 10:00:00",
  last_login_time: null,
  access_level: "front",
};

let db;
let calls;
let row;
let laravelSearch;
let lookup;
const REAL = { email: "sarah.obrien@gmail.com", lastname: "O'Brien", mobile: "0412345678", gender: "Female", unreadable: false };
const real = {
  list: queries.list,
  one: queries.one,
  counts: queries.counts,
  guestWalletCents: queries.guestWalletCents,
  walletBalanceCents: queries.walletBalanceCents,
  updateFlags: queries.updateFlags,
  check: laravel.checkEmailPassword,
  /* Two different functions: one key each, or the second would overwrite the first and laravel.searchUsers would be
     "restored" to the identity search. */
  laravelSearch: laravel.searchUsers,
  lookup: identity.lookup,
  forList: identity.forList,
  available: identity.available,
  findIds: identity.findIds,
  identitySearch: identity.search,
};

beforeEach(() => {
  authHelper.resetLockouts();
  /* The fake database numbers sessions from 1 in every test, so a window left open by an earlier test would belong
     to this test's session of the same number. */
  identityAccessStore._reset();
  calls = [];
  row = { ...CUSTOMER };
  laravelSearch = async () => ({ ok: true, ids: [777, 778] });
  /* The Laravel store: the real details for 501 (the masked copies must never surface). */
  lookup = async (ids) => ({ ok: true, byId: new Map(ids.filter((i) => Number(i) === 501).map((i) => [Number(i), { ...REAL }])) });
  identity.lookup = (ids) => {
    calls.push({ name: "identityLookup", ids });
    return lookup(ids);
  };
  /* After the code the list reads its people through identity.forList (owner, 4 Dec 2026): the same store, with
     nobody still being read. */
  identity.forList = async (ids) => {
    calls.push({ name: "identityForList", ids });
    const r = await lookup(ids);
    return r.ok ? { ...r, pending: new Set() } : r;
  };
  identity.available = () => false; // search falls back to the Laravel service unless a test says otherwise
  queries.list = async (filters, paging) => {
    calls.push({ name: "list", filters, paging });
    return { rows: [row], total: 1 };
  };
  queries.one = async (id) => (id === 501 ? { ...row } : id === 1 ? { ...row, id: 1, access_level: "all" } : null);
  /* The record also reads the two wallets for an admin who may read finance; no database here. */
  queries.guestWalletCents = async () => 0;
  queries.walletBalanceCents = async () => 0;
  queries.counts = async () => ({ dogs: { total: 2, active: 1 }, spaces: { total: 1, live: 1 }, bookings_as_guest: { upcoming: 1, cancelled: 0, completed: 4 }, bookings_as_host: { upcoming: 0, cancelled: 1, completed: 9 } });
  queries.updateFlags = async (id, fields) => {
    calls.push({ name: "updateFlags", id, fields });
    Object.assign(row, fields);
    return 1;
  };
  laravel.searchUsers = (text) => {
    calls.push({ name: "laravelSearch", text });
    return laravelSearch(text);
  };
  db = fakeDb.install({ Roll: ROLES, ModuleAction: ACTIONS, RollAction: [{ roll_id: 7, action_id: 120 }, { roll_id: 7, action_id: 256 }], User: [person(1, 1), person(3, 7)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  Object.assign(queries, { list: real.list, one: real.one, counts: real.counts, updateFlags: real.updateFlags, guestWalletCents: real.guestWalletCents, walletBalanceCents: real.walletBalanceCents });
  laravel.checkEmailPassword = real.check;
  laravel.searchUsers = real.laravelSearch;
  Object.assign(identity, { lookup: real.lookup, forList: real.forList, available: real.available, findIds: real.findIds, search: real.identitySearch });
});

const tokenFor = async (id) => (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
/* CHANGE-2820 - real contact details need an access code. `as()` is a signed-in
   admin who has entered theirs, so these tests stay about what they are about;
   what a session WITHOUT a code sees is proven in identity-masking-qc. */
const as = async (id, { withAccessCode = true } = {}) => {
  const token = await tokenFor(id);
  if (withAccessCode) unlockIdentityAccess(token);
  return {
    get: (url) => request(app).get(url).set("Authorization", `Bearer ${token}`),
    patch: (url, body) => request(app).patch(url).set("Authorization", `Bearer ${token}`).send(body),
    post: (url, body) => request(app).post(url).set("Authorization", `Bearer ${token}`).send(body),
  };
};

/* ===================== access ===================== */

test("customers need a session; viewing needs customers.view, switches need customers.edit", async () => {
  assert.equal((await request(app).get("/api/customers")).status, 401);
  const operator = await as(3); // customer_list + customer_view only
  assert.equal((await operator.get("/api/customers")).status, 200);
  assert.equal((await operator.get("/api/customers/501")).status, 200);
  const res = await operator.patch("/api/customers/501/flags", { active: "0" });
  assert.equal(res.status, 403);
});

/* ===================== list ===================== */

test("the list answers the standard shape with readable labels: the MASKED email, mobile and surname without the code, the real ones after it (owner, 4 Dec 2026)", async () => {
  const masked = await (await as(1, { withAccessCode: false })).get("/api/customers");
  assert.equal(masked.body.data.rows[0].identity, "masked");
  assert.equal(masked.body.data.identity_revealed, false);
  assert.equal(masked.body.data.notice, null);
  assert.doesNotMatch(JSON.stringify(masked.body), /sarah\.obrien@gmail\.com|O'Brien|0412345678/, "nothing real before the code");
  assert.equal(calls.find((x) => x.name === "identityForList"), undefined, "nothing is read before the code");

  const admin = await as(1);
  const res = await admin.get("/api/customers");
  assert.equal(res.status, 200);
  const [c] = res.body.data.rows;
  assert.equal(res.body.data.total, 1);
  assert.equal(c.sign_in, "Apple");
  assert.equal(c.account_label, "Dog owner and host");
  assert.equal(c.verified, false, "one flag off = not verified");
  assert.deepEqual(c.flags, { mobileverification: "1", emailverification: "1", idverification: "0", isgreenidverified: "1" });
  /* Owner, 4 Dec 2026 (replacing the 26 Nov rule): after the code the list shows the real details too. */
  assert.deepEqual([c.identity, c.email, c.lastname, c.mobile], ["ok", REAL.email, REAL.lastname, REAL.mobile]);
  assert.equal(res.body.data.identity_revealed, true);
  assert.equal(res.body.data.identity_pending, 0);
  assert.equal(c.newsletter, true);
  assert.equal(res.body.data.notice, null);
  assert.equal(calls.filter((x) => x.name === "identityForList").length, 1, "one read for the page's people");
  assert.equal(calls.find((x) => x.name === "identityLookup"), undefined, "a list never uses the read of a record page");
});

test("real details unavailable on a customer's own page (after the code): the field is empty and the notice says why", async () => {
  const admin = await as(1);
  lookup = async () => ({ ok: false, reason: "not_configured" });
  let res = await admin.get("/api/customers/501");
  assert.equal(res.status, 200, "the record still opens");
  assert.equal(res.body.data.customer.email, null);
  assert.equal(res.body.data.customer.identity, "unavailable");
  assert.match(res.body.data.notice, /not set up yet/);
  lookup = async () => ({ ok: false, reason: "unreachable" });
  res = await admin.get("/api/customers/501");
  assert.equal(res.status, 200, "the record still opens");
  assert.equal(res.body.data.customer.email, null);
  assert.match(res.body.data.notice, /could not be loaded/);
  lookup = async () => ({ ok: true, byId: new Map() });
  res = await admin.get("/api/customers/501");
  assert.equal(res.body.data.customer.identity, "missing", "no row for this person in the encryption service");
  lookup = async () => ({ ok: true, byId: new Map([[501, { email: null, lastname: "O'Brien", mobile: "", gender: "", unreadable: true }]]) });
  res = await admin.get("/api/customers/501");
  assert.equal(res.body.data.customer.identity, "unreadable");
  assert.equal(res.body.data.customer.email, null);
});

test("search with the store set up: any PART of the email / surname / mobile; several words must each match", async () => {
  const admin = await as(1);
  identity.available = () => true;
  const index = { "sarah.obrien@gmail": [501], obrien: [501, 502], sarah: [501, 503], "@gmail": [501, 600] };
  identity.search = async (text) => {
    calls.push({ name: "storeSearch", text });
    return { ok: true, ids: index[text] || [], more: false };
  };
  await admin.get("/api/customers?search=sarah.obrien@gmail");
  assert.deepEqual(calls.find((c) => c.name === "list").filters.search_ids, [501]);
  assert.equal(calls.find((c) => c.name === "list").filters.search_words, undefined, "one word, no word-by-word match");
  assert.equal(calls.some((c) => c.name === "laravelSearch"), false, "the whole-value Laravel lookup is not used");
  calls = [];
  await admin.get("/api/customers?search=" + encodeURIComponent("Sarah  OBrien"));
  const f = calls.find((c) => c.name === "list").filters;
  assert.deepEqual(f.search_words, [
    { word: "Sarah", ids: [] },
    { word: "OBrien", ids: [] },
  ], "each word asked of the index exactly as typed (the index ignores case itself)");
  assert.deepEqual(calls.filter((c) => c.name === "storeSearch").map((c) => c.text), ["Sarah", "OBrien"]);
  calls = [];
  await admin.get("/api/customers?search=" + encodeURIComponent("0412 345"));
  assert.equal(calls.find((c) => c.name === "list").filters.search_words, undefined, "a number with spaces is one search, not words");
});

test("search: every match is used (never cut); store not answering -> name and ID only, with a notice", async () => {
  const admin = await as(1);
  identity.available = () => true;
  const many = Array.from({ length: 20000 }, (_, i) => i + 1);
  identity.search = async () => ({ ok: true, ids: many, more: false });
  let res = await admin.get("/api/customers?search=gm");
  assert.equal(res.body.data.notice, null);
  assert.equal(calls.find((c) => c.name === "list").filters.search_ids.length, 20000);
  identity.search = async () => ({ ok: false, reason: "unreachable" });
  calls = [];
  res = await admin.get("/api/customers?search=sarah");
  assert.match(res.body.data.notice, /not available right now - showing matches by name and ID only/);
  assert.equal(calls.find((c) => c.name === "list").filters.search_ids, undefined);
});

test("buildWhere: several words become one AND of (first name LIKE or ids), wildcards escaped, no ids -> first name only", () => {
  const w = buildWhere({ roll_ids: [6], search: "sarah ob_rien", search_ids: [], search_words: [{ word: "sarah", ids: [501] }, { word: "ob_rien", ids: [] }] });
  assert.match(w.where, /\(\(u\.firstname LIKE :like0 COLLATE utf8mb4_unicode_ci OR u\.id IN \(:people0\)\) AND \(u\.firstname LIKE :like1 COLLATE utf8mb4_unicode_ci\)\)/);
  assert.equal(w.replacements.like1, "%ob\\_rien%");
  assert.deepEqual(w.replacements.people0, [501]);
});

test("every filter reaches the query in its exact form; dates become whole days", async () => {
  const admin = await as(1);
  const qs =
    "status=deactivated&verified=0&account_type=dog&account_type=both&user_type=1&sign_in=1&sign_in=3&two_fa=1&newsletter=0&state=nsw" +
    "&joined_from=2026-01-01&joined_to=2026-01-31&login_from=2026-02-01&login_to=2026-02-28&sort=last_login_time&order=asc&per_page=50&page=2";
  const res = await admin.get(`/api/customers?${qs}`);
  assert.equal(res.status, 200);
  const { filters, paging } = calls.find((c) => c.name === "list");
  assert.equal(filters.status, "deactivated");
  assert.equal(filters.verified, "0");
  assert.deepEqual(filters.account_type, ["dog", "both"]);
  assert.equal(filters.user_type, "1");
  assert.deepEqual(filters.sign_in, ["1", "3"]);
  assert.equal(filters.two_fa, "1");
  assert.equal(filters.newsletter, "0");
  assert.deepEqual(filters.state_spellings, ["nsw", "new south wales"]);
  assert.equal(filters.joined_from, "2026-01-01");
  assert.equal(filters.joined_to_exclusive, "2026-02-01", "the end day is included");
  assert.equal(filters.login_to_exclusive, "2026-03-01");
  assert.deepEqual([paging.sort, paging.order, paging.perPage, paging.page, paging.offset], ["last_login_time", "asc", 50, 2, 50]);
});

test("a single value of a repeatable filter is accepted as a list", async () => {
  const admin = await as(1);
  await admin.get("/api/customers?account_type=space&sign_in=0");
  const { filters } = calls.find((c) => c.name === "list");
  assert.deepEqual(filters.account_type, ["space"]);
  assert.deepEqual(filters.sign_in, ["0"]);
});

test("invalid filters are refused with a plain message - including the old admin's injectable sort", async () => {
  const admin = await as(1);
  const bad = [
    ["status=gone", /Status must be/],
    ["verified=yes", /Verified must be/],
    ["account_type=cat", /Account type must be/],
    ["sign_in=9", /Sign-in method must be/],
    ["state=XX", /State must be/],
    ["joined_from=2026-02-30", /real date/],
    ["joined_from=2026-03-01&joined_to=2026-02-01", /must be on or before/],
    ["login_from=2026-03-01&never_signed_in=1", /either “never signed in”/],
    ["sort=id;DROP%20TABLE%20dtm_user", /Sort must be one of/],
    ["sort=password", /Sort must be one of/],
    ["per_page=1000", /Rows per page/],
    ["search=" + "x".repeat(101), /too long/],
  ];
  for (const [qs, message] of bad) {
    const res = await admin.get(`/api/customers?${qs}`);
    assert.equal(res.status, 400, qs);
    assert.match(res.body.message, message, qs);
  }
  assert.equal(calls.filter((c) => c.name === "list").length, 0, "nothing reached SQL");
});

test("search: Laravel is asked for the whole value; its ids join the name/id match; its failure still lists, with a notice", async () => {
  const admin = await as(1);
  await admin.get("/api/customers?search=%20sarah@example.com%20");
  assert.deepEqual(calls.find((c) => c.name === "laravelSearch").text, "sarah@example.com");
  assert.deepEqual(calls.find((c) => c.name === "list").filters.search_ids, [777, 778]);

  calls.length = 0;
  await admin.get("/api/customers?search=a");
  assert.equal(calls.some((c) => c.name === "laravelSearch"), false, "one letter is not sent to Laravel");

  calls.length = 0;
  laravelSearch = async () => ({ ok: false, reason: "timeout" });
  const res = await admin.get("/api/customers?search=sarah");
  assert.equal(res.status, 200);
  assert.match(res.body.data.notice, /not available right now/);
  assert.equal(calls.find((c) => c.name === "list").filters.search_ids, undefined);
});

test("buildWhere: customers only, LIKE wildcards in the search are escaped, values bound (status rules: customers-status-all-qc)", () => {
  assert.match(buildWhere({}).where, /^\(u\.roll_id = 0 OR u\.roll_id IS NULL\)/, "no front role known -> only people with no role, never everyone");
  const plain = buildWhere({ roll_ids: [6] });
  assert.match(plain.where, /^\(u\.roll_id IN \(:customerRolls\) OR u\.roll_id = 0 OR u\.roll_id IS NULL\)/, "the app's rule: a front role OR no role (no JOIN)");
  assert.deepEqual(plain.replacements.customerRolls, [6]);
  assert.match(buildWhere({ roll_ids: [6], status: "active" }).where, /\(u\.is_deleted <> '1' OR u\.is_deleted IS NULL\)/, "an empty is_deleted (5 real rows) is a live account");
  assert.match(buildWhere({ status: "deleted" }).where, /u\.is_deleted = '1'/);
  const s = buildWhere({ search: "50%_off\\" });
  assert.equal(s.replacements.like0, "%50\\%\\_off\\\\%");
  const id = buildWhere({ search: "17475", search_ids: [9] });
  assert.match(id.where, /u\.id = :num0/);
  assert.match(id.where, /u\.id IN \(:people0\)/);
  assert.equal(id.replacements.num0, 17475);
  assert.doesNotMatch(JSON.stringify(buildWhere({ state_spellings: ["wa"], account_type: ["dog"] }).where), /'wa'|'dog'/, "values never pasted into SQL");
});

/* ===================== record ===================== */

test("GET /customers/:id: the record with its counts; an admin account or unknown id is 404", async () => {
  const admin = await as(1);
  const res = await admin.get("/api/customers/501");
  assert.equal(res.status, 200);
  assert.equal(res.body.data.customer.firstname, "Sarah");
  assert.equal(res.body.data.counts.bookings_as_host.completed, 9);
  assert.match(res.body.data.flag_meta.emailverification.offEffect, /refuses sign-in/);
  assert.equal((await admin.get("/api/customers/1")).status, 404, "admins live in their own module");
  assert.equal((await admin.get("/api/customers/999")).status, 404);
  assert.equal((await admin.get("/api/customers/abc")).status, 400);
});

/* ===================== switches ===================== */

test("PATCH flags: the account switch is written, logged with before and after, and the message names it", async () => {
  const admin = await as(1);
  const res = await admin.patch("/api/customers/501/flags", { active: "0" });
  assert.equal(res.status, 200);
  assert.deepEqual(calls.find((c) => c.name === "updateFlags").fields, { active: "0" });
  assert.equal(res.body.message, "Saved - Account: Deactivated.");
  assert.equal(res.body.data.verified, false, "verification is untouched");
  const logRow = db.tables.ActivityLog.at(-1);
  assert.equal(logRow.log_type, "Customer updated");
  assert.deepEqual(JSON.parse(logRow.save_old_data), { active: "1" });
  assert.deepEqual(JSON.parse(logRow.save_new_data), { active: "0" });
  assert.equal(logRow.user_name, "F1 L***", "actor named as stored");
});

test("verification is the customer's own (as in the app): no flag, and no Verify all, can be changed here", async () => {
  const admin = await as(1);
  for (const column of ["emailverification", "mobileverification", "idverification", "isgreenidverified"]) {
    for (const value of ["0", "1"]) {
      const res = await admin.patch("/api/customers/501/flags", { [column]: value });
      assert.equal(res.status, 400, `${column}=${value}`);
      assert.match(res.body.message, /Verification is done by the customer in the app/);
    }
  }
  const mixed = await admin.patch("/api/customers/501/flags", { active: "0", idverification: "1" });
  assert.equal(mixed.status, 400, "smuggled alongside the account switch is refused too");
  assert.equal((await admin.post("/api/customers/501/verify-all", {})).status, 404, "the old admin's Verify all is not carried over");
  assert.equal(calls.some((c) => c.name === "updateFlags"), false);
});

test("PATCH flags: nothing changed -> 400; unknown column -> 400; a deleted account -> 409", async () => {
  const admin = await as(1);
  assert.match((await admin.patch("/api/customers/501/flags", { active: "1" })).body.message, /Nothing has changed/);
  const unknown = await admin.patch("/api/customers/501/flags", { roll_id: "1" });
  assert.equal(unknown.status, 400, "a role cannot be smuggled in through the switches");
  assert.equal((await admin.patch("/api/customers/501/flags", {})).status, 400);
  assert.equal((await admin.patch("/api/customers/501/flags", { active: "2" })).status, 400);
  row.is_deleted = "1";
  assert.equal((await admin.patch("/api/customers/501/flags", { active: "0" })).status, 409);
  assert.equal(calls.some((c) => c.name === "updateFlags"), false);
});


test("raw-query dates are bound as UTC text, never a Date (which the driver would write in the machine's time zone)", () => {
  assert.equal(utc(new Date("2026-10-24T10:02:35.897Z")), "2026-10-24 10:02:35");
  assert.equal(utc("2026-10-31T23:59:59.000Z"), "2026-10-31 23:59:59");
});

test("customerRule: the app's isFrontLoginRole - a front role or no role at all; an admin role is not a customer", () => {
  const { isCustomerRow, customerSql, notDeletedSql } = require("../src/helpers/customer-rule.helper");
  assert.equal(isCustomerRow({ roll_id: 0, access_level: null }), true, "no role (14 staging accounts, e.g. a real host)");
  assert.equal(isCustomerRow({ roll_id: null, access_level: null }), true);
  assert.equal(isCustomerRow({ roll_id: 6, access_level: "front" }), true);
  assert.equal(isCustomerRow({ roll_id: 1, access_level: "all" }), false);
  assert.equal(isCustomerRow({ roll_id: 99, access_level: null }), false, "a role that no longer exists is not assumed to be a customer");
  assert.equal(customerSql("x", [6, 9]).sql, "(x.roll_id IN (:customerRolls) OR x.roll_id = 0 OR x.roll_id IS NULL)");
  assert.equal(notDeletedSql("x"), "(x.is_deleted <> '1' OR x.is_deleted IS NULL)");
});

/* Owner, 22 Dec 2026: the user's page showed no wallet balance, unlike the old admin (Guest Wallet and Host Wallet
   on its customer view). The figures are the same ones the Users list shows, behind the same finance permission. */
test("record: the guest wallet and the host wallet, only for an admin who may read finance", async (t) => {
  t.mock.method(queries, "walletBalanceCents", async (id) => (id === 501 ? 4550 : 0));
  t.mock.method(queries, "guestWalletCents", async (id) => (id === 501 ? -1225 : 0));
  const admin = await as(1);
  let res = await admin.get("/api/customers/501");
  assert.equal(res.status, 200);
  const type = res.body.data.customer.account_type;
  const expected = { guest_cents: ["dog", "both"].includes(type) ? -1225 : null, host_cents: ["space", "both"].includes(type) ? 4550 : null };
  assert.deepEqual(res.body.data.wallets, expected);
  res = await (await as(3)).get("/api/customers/501");
  assert.equal(res.status, 200);
  assert.equal(Object.hasOwn(res.body.data, "wallets"), false, "no finance permission, no balances");
});

test("guestWalletCents reads the newest guest ledger row; none means $0", async (t) => {
  const answers = [[[{ cents: "-1225" }]], [[]]];
  let sql = "";
  t.mock.method(sequelize, "query", async (text, options) => { sql = text; assert.deepEqual(options.replacements, { id: 501 }); return answers.shift(); });
  /* The shared setup stubs the read for the record tests; this test runs the real one. */
  assert.equal(await real.guestWalletCents.call(queries, 501), -1225);
  assert.match(sql, /FROM dtm_dog_transaction t WHERE t\.userid = :id ORDER BY t\.id DESC LIMIT 1/);
  assert.equal(await real.guestWalletCents.call(queries, 501), 0);
});
