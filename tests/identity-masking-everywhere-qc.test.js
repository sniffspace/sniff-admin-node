// CHANGE-2820 - the access-code gate on every screen that shows a person:
// admin users, bookings, spaces, host payouts, transactions and SniffBank (customers
// and bank details are in identity-masking-qc.test.js). Without a code every one of
// them answers from the masked copies already in the main table, never asks the
// sign-in store, and a real email / surname cannot be found by SEARCHING for it either.
//
// Database, sign-in store and sends are all stubbed; NODE_ENV=test locks writes and sends.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const { identity } = require("../src/services/identity.service");
const access = require("../src/services/identity-access.service");
const spacesQueries = require("../src/modules/spaces/spaces.queries").queries;
const bookingQueries = require("../src/modules/bookings/bookings.queries").queries;
const fakeDb = require("./_fake-db");
const { unlock } = require("./_identity-access");

const ROLES = [{ id: 1, name: "Administrator", access_level: "all", access_type: "all" }];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });

const REAL = { lastname: "REALSURNAME", email: "real.person@example.test", mobile: "0411222333", gender: "female", unreadable: false };
const LEAK = /REALSURNAME|real\.person@example\.test|0411222333/;

let db;
let lookups;
let listReads;
let searches;
const saved = {};

beforeEach(() => {
  authHelper.resetLockouts();
  access._reset();
  lookups = 0;
  searches = [];
  Object.assign(saved, { lookup: identity.lookup, forList: identity.forList, search: identity.search, available: identity.available, check: laravel.checkEmailPassword });
  listReads = 0;
  /* A list's read after the code (identity.forList, owner 4 Dec 2026): everyone already read, nobody pending. */
  identity.forList = async (ids) => {
    listReads += 1;
    return { ok: true, byId: new Map(ids.map((id) => [Number(id), { ...REAL }])), pending: new Set() };
  };
  identity.available = () => true;
  identity.lookup = async (ids) => {
    if (ids.length === 1 && Number(ids[0]) === 1) return { ok: true, byId: new Map([[1, { email: "admin@example.test", lastname: "Admin", unreadable: false }]]) };
    lookups += 1;
    return { ok: true, byId: new Map(ids.map((id) => [Number(id), { ...REAL }])) };
  };
  identity.search = async (text) => {
    searches.push(text);
    return { ok: true, ids: [901], more: false };
  };
  db = fakeDb.install({ Roll: ROLES, ModuleAction: [], RollAction: [], User: [person(1, 1), { ...person(2, 1), lastname: "A****", email: "ad**@e****.com" }] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});

afterEach(() => {
  db.restore();
  access._reset();
  identity.lookup = saved.lookup;
  identity.forList = saved.forList;
  identity.search = saved.search;
  identity.available = saved.available;
  laravel.checkEmailPassword = saved.check;
});

const as = async (id = 1, { code = false } = {}) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  if (code) unlock(token);
  return { get: (url) => request(app).get(url).set("Authorization", `Bearer ${token}`) };
};

/* ---------------- admin users ---------------- */

test("admin users: masked copies before the code and the store is never asked; after it, real details through the list's read (owner, 4 Dec 2026)", async () => {
  const masked = await (await as()).get("/api/admins");
  assert.equal(masked.status, 200);
  const row = masked.body.data.rows.find((r) => r.id === 2);
  assert.equal(row.email, "ad**@e****.com");
  assert.equal(row.lastname, "A****");
  assert.equal(row.identity, "masked");
  assert.equal(masked.body.data.identity_revealed, false);
  assert.equal(lookups, 0);
  assert.doesNotMatch(JSON.stringify(masked.body), LEAK);

  assert.equal(listReads, 0);

  const after = await (await as(1, { code: true })).get("/api/admins");
  assert.equal(after.body.data.rows.find((r) => r.id === 2).email, REAL.email);
  assert.equal(after.body.data.rows.find((r) => r.id === 2).lastname, REAL.lastname);
  assert.equal(after.body.data.identity_revealed, true);
  assert.equal(listReads, 1);
  assert.equal(lookups, 0, "a list never uses the record page's read");
});

/* ---------------- spaces ---------------- */

const SPACE = (o = {}) => ({
  id: 565, space_id: 7, userid: 501, name: "Big Yard", suburb: "Bondi", state: "NSW", postcode: "2026", hourrate: "20.00", additional_price: "5.00",
  no_of_dogs_allowed: 2, maxdogs: 4, timeperbooking: "2", isactive: 1, isdraft: 0, avg_rating: "4.5", total_review: 3, createddate: "2026-01-01 00:00:00", live_date: null,
  has_calendar: 1, host_firstname: "Sarah", host_masked_lastname: "O****", host_masked_email: "sa****@e****.com", host_masked_mobile: "04******75", ...o,
});

test("spaces: the host is masked before the code and real after it (owner, 4 Dec 2026); the search itself runs either way", async () => {
  const savedList = spacesQueries.list;
  let filtersSeen;
  spacesQueries.list = async (filters) => {
    filtersSeen = filters;
    return { rows: [SPACE()], total: 1 };
  };
  try {
    const masked = await (await as()).get("/api/spaces?search=real.person@example.test");
    assert.equal(masked.status, 200);
    const row = masked.body.data.rows[0];
    assert.equal(row.host_name, "Sarah O****");
    assert.equal(row.host_email, "sa****@e****.com");
    assert.equal(row.host_identity, "masked");
    assert.equal(masked.body.data.identity_revealed, false);
    assert.equal(lookups, 0);
    /* CHANGE-2831 - the search itself works without the code; what is shown stays masked */
    assert.deepEqual(searches, ["real.person@example.test"], "the real-name index IS searched while masked (owner 2026-10-26)");
    assert.deepEqual(filtersSeen.words.map((w) => w.people), [[901]], "each word carries the people the index found for it (owner, 18 Dec 2026)");
    assert.equal(masked.body.data.notice, null);
    assert.doesNotMatch(JSON.stringify(masked.body), LEAK);

    assert.equal(listReads, 0);

    /* Owner, 4 Dec 2026: after the code the list shows the real host too - the search runs the same way. */
    const after = await (await as(1, { code: true })).get("/api/spaces?search=real.person@example.test");
    assert.equal(after.body.data.rows[0].host_name, "Sarah REALSURNAME");
    assert.equal(after.body.data.rows[0].host_email, REAL.email);
    assert.equal(after.body.data.rows[0].host_identity, "ok");
    assert.equal(after.body.data.identity_revealed, true);
    assert.deepEqual(searches, ["real.person@example.test", "real.person@example.test"]);
    assert.deepEqual(filtersSeen.words.map((w) => w.people), [[901]], "each word carries the people the index found for it (owner, 18 Dec 2026)");
    assert.equal(listReads, 1);
    assert.equal(lookups, 0, "a list never uses the record page's read");
  } finally {
    spacesQueries.list = savedList;
  }
});

/* ---------------- bookings: searching ---------------- */

test("bookings: a real surname and a long number (a mobile) are searched with or without the code; the rows stay masked", async () => {
  const savedList = bookingQueries.list;
  let filtersSeen;
  bookingQueries.list = async (filters) => {
    filtersSeen = filters;
    return { rows: [], total: 0, byStatus: [] };
  };
  try {
    await (await as()).get("/api/bookings?search=REALSURNAME");
    assert.deepEqual(searches, ["REALSURNAME"]);
    assert.deepEqual(filtersSeen.words.map((w) => w.people), [[901]], "each word carries the people the index found for it (owner, 18 Dec 2026)");

    await (await as()).get("/api/bookings?search=0411222333");
    assert.deepEqual(searches, ["REALSURNAME", "0411222333"], "a long number is looked up as a mobile too");

    await (await as(1, { code: true })).get("/api/bookings?search=REALSURNAME");
    assert.deepEqual(searches, ["REALSURNAME", "0411222333", "REALSURNAME"]);
    assert.deepEqual(filtersSeen.words.map((w) => w.people), [[901]], "each word carries the people the index found for it (owner, 18 Dec 2026)");
  } finally {
    bookingQueries.list = savedList;
  }
});

/* ---------------- finance: the real module code, only the database answers are faked ---------------- */

const { sequelize } = require("../src/bootstrap/database");
const payouts = require("../src/modules/finance/finance.payouts");
const ledger = require("../src/modules/finance/finance.ledger");
const sniffbank = require("../src/modules/finance/finance.sniffbank");

/** Answers each raw query by what it reads; anything unknown is an empty result. */
const fakeQueries = (answers) => {
  const original = sequelize.query;
  sequelize.query = async (sql, options = {}) => {
    const text = String(sql);
    for (const [needle, rows] of answers) {
      if (text.includes(needle)) return [typeof rows === "function" ? rows(options) : rows, []];
    }
    return [[], []];
  };
  return () => {
    sequelize.query = original;
  };
};

const MASKED_COPIES = { masked_lastname: "O****", masked_email: "sa****@e****.com", masked_mobile: "04******75" };
const SUMS = { userid: 501, c_n: 1, c_sum: "25.00", c_ids: 1, c_max: 1, d_n: 0, d_sum: "0", d_ids: 0, d_max: 0 };

test("host payouts: the host is masked until the code, the store is never asked", async () => {
  const restore = fakeQueries([
    ["FROM dtm_transaction t WHERE t.is_paid = '0'", [SUMS]],
    ["FROM dtm_transaction t WHERE t.is_paid = '1'", []],
    ["u.accountid", [{ id: 501, firstname: "Sarah", accountid: "1001", spaces: "Big Yard", bank_id: 3, bank_created: null, bank_updated: null, ...MASKED_COPIES }]],
  ]);
  try {
    const masked = await payouts.list({ month: 9, year: 2026, state: "to_pay" }, { offset: 0, limit: 25, sort: "amount_cents", order: "desc" }, false);
    const host = masked.rows[0].host;
    assert.equal(host.name, "Sarah O****");
    assert.equal(host.email, "sa****@e****.com");
    assert.equal(host.mobile, "04******75");
    assert.equal(host.identity, "masked");
    assert.equal(masked.identity_revealed, false);
    assert.equal(lookups, 0);
    assert.doesNotMatch(JSON.stringify(masked), LEAK);

    const real = await payouts.list({ month: 9, year: 2026, state: "to_pay" }, { offset: 0, limit: 25, sort: "amount_cents", order: "desc" }, true);
    assert.equal(real.rows[0].host.name, "Sarah REALSURNAME");
    assert.equal(real.rows[0].host.email, REAL.email);
    assert.equal(real.rows[0].host.identity, "ok");
    assert.equal(lookups, 1);
  } finally {
    restore();
  }
});

test("transactions: the host's surname is masked until the code, in the list and the export", async () => {
  const row = { id: 1, userid: 501, booking_id: "50047001", type: "c", description: "Booking", amount: "25.00", liablities_amount: "0", balance: "25.00", is_paid: "0", paid_date: null, booking_date: "2026-09-05", created_date: new Date("2026-09-05T00:00:00Z"), firstname: "Sarah", masked_lastname: "O****", booking_row: 7 };
  const restore = fakeQueries([
    ["COUNT(*) AS n, COALESCE(SUM", [{ n: 1, credits: "25.00", debits: "0" }]],
    ["FROM dtm_transaction t LEFT JOIN dtm_user u", [row]],
  ]);
  try {
    const masked = await ledger.list({}, { offset: 0, limit: 25, sort: "id", order: "desc" }, false);
    assert.equal(masked.rows[0].host.name, "Sarah O****");
    assert.equal(masked.rows[0].host.identity, "masked");
    assert.equal(masked.identity_revealed, false);
    assert.equal(lookups, 0);
    assert.doesNotMatch(JSON.stringify(masked), LEAK);

    const real = await ledger.list({}, { offset: 0, limit: 25, sort: "id", order: "desc" }, true);
    assert.equal(real.rows[0].host.name, "Sarah REALSURNAME");
    assert.equal(real.identity_revealed, true);
  } finally {
    restore();
  }
});

test("SniffBank: the guest's wallet page and list are masked until the code", async () => {
  const guestRow = { id: 700, firstname: "Donna", usertimezone: "600", ...MASKED_COPIES };
  const restore = fakeQueries([
    ["u.usertimezone FROM dtm_user u WHERE u.id", [guestRow]],
    ["SELECT /*+ MAX_EXECUTION_TIME(8000) */ t.id, t.balance FROM dtm_dog_transaction", [{ id: 5, balance: "16.00" }]],
    ["COUNT(*) AS n FROM dtm_dog_transaction", [{ n: 0 }]],
  ]);
  try {
    const masked = await sniffbank.guest(700, { limit: 25, offset: 0, page: 1, perPage: 25 }, false);
    assert.equal(masked.data.guest.name, "Donna O****");
    assert.equal(masked.data.guest.email, "sa****@e****.com");
    assert.equal(masked.data.guest.identity, "masked");
    assert.equal(masked.data.identity_revealed, false);
    assert.equal(lookups, 0);
    assert.doesNotMatch(JSON.stringify(masked), LEAK);

    const real = await sniffbank.guest(700, { limit: 25, offset: 0, page: 1, perPage: 25 }, true);
    assert.equal(real.data.guest.name, "Donna REALSURNAME");
    assert.equal(real.data.guest.email, REAL.email);
  } finally {
    restore();
  }
});
