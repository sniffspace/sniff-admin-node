// The guest booking list (myAdmin's guest_booking_list, owner 30 Nov 2026): guests ranked by how
// many bookings they hold. Rights, validation, the exact SQL of each read (grouped first so a
// million bookings are never joined to every user), masked names before the access code and real
// surnames after it (owner, 4 Dec 2026), and paging. SQL is stubbed.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const { sequelize } = require("../src/bootstrap/database");
const { identity } = require("../src/services/identity.service");
const { forgetDeleted } = require("../src/modules/bookings/bookings.queries");
const fakeDb = require("./_fake-db");
const { unlock: unlockIdentityAccess, access: identityAccessStore } = require("./_identity-access");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 8, name: "Spaces only", access_level: "admin", access_type: "selected" },
];
const ACTIONS = [{ id: 301, module_key: "mod_adminspace", action: "space_list" }];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const GUEST = (o) => ({ id: 700, firstname: "Donna", masked_lastname: "E****", accountid: 20286, state: "NSW", postcode: "2000", created_date: "2025-03-04 10:00:00", total_booking: 12, ...o });

let db;
let sqls;
let lookups;
let deletedRows;
const saved = {};
beforeEach(() => {
  authHelper.resetLockouts();
  identityAccessStore._reset();
  forgetDeleted();
  sqls = [];
  lookups = 0;
  deletedRows = [];
  saved.query = sequelize.query;
  sequelize.query = async (sql, options = {}) => {
    const text = String(sql).replace(/\s+/g, " ").trim();
    sqls.push({ sql: text, replacements: options.replacements || {} });
    if (text.includes("is_deleted <> 0")) return [deletedRows, []];
    if (/COUNT\(DISTINCT b\.user_id\) AS total|COUNT\(\*\) AS total FROM dtm_user/.test(text)) return [[{ total: 41 }], []];
    if (text.includes("AS total_booking")) return [[GUEST(), GUEST({ id: 701, firstname: "Ubed", masked_lastname: "N**", accountid: null, state: "", postcode: "", total_booking: 3 })], []];
    return [[], []];
  };
  Object.assign(saved, { lookup: identity.lookup, check: laravel.checkEmailPassword });
  identity.lookup = async () => {
    lookups += 1;
    return { ok: true, byId: new Map() };
  };
  db = fakeDb.install({ Roll: ROLES, ModuleAction: ACTIONS, RollAction: [{ roll_id: 8, action_id: 301 }], User: [person(1, 1), person(4, 8)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  sequelize.query = saved.query;
  identity.lookup = saved.lookup;
  laravel.checkEmailPassword = saved.check;
});

const as = async (id, { code = false } = {}) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  if (code) unlockIdentityAccess(token);
  return { get: (url) => request(app).get(url).set("Authorization", `Bearer ${token}`) };
};
const reads = () => sqls.filter((s) => /total_booking|AS total\b/.test(s.sql));

test("rights: signed out 401; without bookings.view 403; the word guests never reads as a booking id", async () => {
  assert.equal((await request(app).get("/api/bookings/guests")).status, 401);
  assert.equal((await (await as(4)).get("/api/bookings/guests")).status, 403);
  const res = await (await as(1)).get("/api/bookings/guests");
  assert.equal(res.status, 200);
  assert.equal(res.body.success, "1");
});

test("the list without the access code: masked surname, the count as a number, paging totals; the sign-in store is never asked", async () => {
  const res = await (await as(1)).get("/api/bookings/guests");
  assert.deepEqual(res.body.data.rows[0], { id: 700, firstname: "Donna", lastname: "E****", identity: "masked", account_no: "20286", state: "NSW", postcode: "2000", joined: "2025-03-04 10:00:00", total_bookings: 12 });
  assert.deepEqual(res.body.data.rows[1], { id: 701, firstname: "Ubed", lastname: "N**", identity: "masked", account_no: "", state: "", postcode: "", joined: "2025-03-04 10:00:00", total_bookings: 3 });
  assert.deepEqual([res.body.data.identity_revealed, res.body.data.identity_pending, res.body.data.notice], [false, 0, null]);
  assert.equal(res.body.data.total, 41);
  assert.equal(res.body.data.total_pages, 2);
  assert.equal(res.body.data.page, 1);
  assert.equal(res.body.data.per_page, 25);
  assert.equal(lookups, 0, "without the code nothing is read");
});

test("after the access code: the real surname through the list's read; one still being read keeps its masked copy and is counted (owner, 4 Dec 2026)", async () => {
  const savedForList = identity.forList;
  const listReads = [];
  identity.forList = async (ids) => {
    listReads.push(ids.map(Number));
    return { ok: true, byId: new Map([[700, { lastname: "Evans", email: "donna@example.test" }]]), pending: new Set([701]) };
  };
  try {
    const res = await (await as(1, { code: true })).get("/api/bookings/guests");
    assert.equal(res.status, 200);
    assert.deepEqual([res.body.data.rows[0].lastname, res.body.data.rows[0].identity], ["Evans", "ok"]);
    assert.deepEqual([res.body.data.rows[1].lastname, res.body.data.rows[1].identity], ["N**", "pending"], "never a blank surname while it is read");
    assert.deepEqual([res.body.data.identity_revealed, res.body.data.identity_pending, res.body.data.notice], [true, 1, null]);
    assert.deepEqual(listReads, [[700, 701]], "one read for the page's people");
    assert.equal(lookups, 0, "a list never uses the read of a record page");

    identity.forList = async () => ({ ok: false, reason: "timeout" });
    const down = await (await as(1, { code: true })).get("/api/bookings/guests");
    assert.equal(down.status, 200, "the list still shows");
    assert.deepEqual(down.body.data.rows.map((r) => [r.lastname, r.identity]), [["E****", "masked"], ["N**", "masked"]]);
    assert.equal(down.body.data.identity_pending, 0, "nothing to wait for: the screen does not keep asking");
    assert.match(down.body.data.notice, /could not be loaded/);
  } finally {
    identity.forList = savedForList;
  }
});

test("default read: bookings are grouped and cut to one page BEFORE users are joined, under the time limit", async () => {
  await (await as(1)).get("/api/bookings/guests?page=3&per_page=10");
  const [count, rows] = reads();
  assert.match(count.sql, /MAX_EXECUTION_TIME\(\d+\)/);
  assert.match(count.sql, /SELECT .*COUNT\(DISTINCT b\.user_id\) AS total FROM dtm_booking b WHERE b\.user_id > 0$/);
  assert.match(rows.sql, /FROM \(SELECT b\.user_id, COUNT\(\*\) AS total_booking FROM dtm_booking b WHERE b\.user_id > 0 GROUP BY b\.user_id ORDER BY total_booking DESC, b\.user_id DESC LIMIT :limit OFFSET :offset\) g JOIN dtm_user u ON u\.id = g\.user_id ORDER BY g\.total_booking DESC, u\.id DESC$/);
  assert.match(rows.sql, /MAX_EXECUTION_TIME\(\d+\)/);
  assert.equal(rows.replacements.limit, 10);
  assert.equal(rows.replacements.offset, 20);
  await (await as(1)).get("/api/bookings/guests?order=asc");
  assert.match(reads().at(-1).sql, /ORDER BY total_booking ASC, b\.user_id DESC LIMIT/);
});

test("deleted bookings are left out by id, never by a scan of is_deleted", async () => {
  deletedRows = [{ id: 9 }, { id: 12 }];
  await (await as(1)).get("/api/bookings/guests");
  const [count, rows] = reads();
  for (const read of [count, rows]) {
    assert.match(read.sql, /b\.id NOT IN \(:deleted\)/);
    assert.deepEqual(read.replacements.deleted, [9, 12]);
    assert.doesNotMatch(read.sql, /is_deleted = 0/);
  }
});

test("search: a first name is matched anywhere in it and bound, a number is found anywhere inside the id and the account number", async () => {
  await (await as(1)).get("/api/bookings/guests?search=do%25n_a");
  let [count, rows] = reads();
  assert.match(count.sql, /COUNT\(\*\) AS total FROM dtm_user u WHERE EXISTS \(SELECT 1 FROM dtm_booking b WHERE b\.user_id = u\.id\) AND \(\(u\.firstname LIKE :like0\)\)$/);
  assert.match(rows.sql, /FROM dtm_user u JOIN dtm_booking b ON b\.user_id = u\.id WHERE \(\(u\.firstname LIKE :like0\)\) GROUP BY u\.id ORDER BY total_booking DESC, u\.id DESC LIMIT :limit OFFSET :offset$/);
  assert.equal(rows.replacements.like0, "%do\\%n\\_a%", "LIKE wildcards typed by the admin are escaped");
  assert.doesNotMatch(rows.sql, /do%n_a/, "the value is bound, never pasted into SQL");
  sqls = [];
  await (await as(1)).get("/api/bookings/guests?search=20286");
  [count, rows] = reads();
  /* Owner, 30 Nov 2026: typing 1320 must find 990001320 and 100990001320 - a number is matched
     anywhere inside the customer ID and the account number, like %1320%, not only as a whole. */
  assert.match(rows.sql, /\(u\.firstname LIKE :like0 OR CAST\(u\.id AS CHAR\) LIKE :like0 OR CAST\(u\.accountid AS CHAR\) LIKE :like0\)/);
  assert.equal(rows.replacements.like0, "%20286%");
  assert.equal(rows.replacements.num0, undefined, "a number is matched anywhere here, never as an exact id");
  assert.match(count.sql, /CAST\(u\.id AS CHAR\) LIKE :like0/);
});

test("sorting by name or joined date pages the guests first and counts only the rows shown", async () => {
  await (await as(1)).get("/api/bookings/guests?sort=firstname&order=asc");
  const rows = reads().at(-1);
  assert.match(rows.sql, /\(SELECT COUNT\(\*\) FROM dtm_booking b WHERE b\.user_id = p\.id\) AS total_booking FROM \(SELECT u\.id, .* FROM dtm_user u WHERE EXISTS \(SELECT 1 FROM dtm_booking b WHERE b\.user_id = u\.id\) ORDER BY u\.firstname ASC, u\.id DESC LIMIT :limit OFFSET :offset\) p ORDER BY p\.firstname ASC, p\.id DESC$/);
  await (await as(1)).get("/api/bookings/guests?sort=joined");
  assert.match(reads().at(-1).sql, /ORDER BY u\.created_date DESC, u\.id DESC LIMIT/);
  const before = sqls.length;
  const bad = await (await as(1)).get("/api/bookings/guests?sort=password");
  assert.equal(bad.status, 400, "an unknown sort is refused, it never reaches SQL");
  assert.equal(reads().length, sqls.slice(0, before).filter((s) => /total_booking|AS total\b/.test(s.sql)).length);
});

/* Owner, 18 Dec 2026: every word typed must be found, each in any field - "Donna 1320" is Donna whose id or account
   number holds 1320, not the phrase "Donna 1320" inside a first name. */
test("search: every word must be found, each in the first name or (a number) anywhere in the id or account number", async () => {
  await (await as(1)).get("/api/bookings/guests?search=Donna%20%201320");
  const [count, rows] = reads();
  assert.equal(rows.replacements.like0, "%Donna%");
  assert.equal(rows.replacements.like1, "%1320%");
  assert.match(rows.sql, /\(\(u\.firstname LIKE :like0\) AND \(u\.firstname LIKE :like1 OR CAST\(u\.id AS CHAR\) LIKE :like1 OR CAST\(u\.accountid AS CHAR\) LIKE :like1\)\)/);
  assert.match(count.sql, /AND \(\(u\.firstname LIKE :like0\) AND /);
});

test("validation: a search that is too long, a bad page size and a bad order are refused in plain words", async () => {
  const admin = await as(1);
  for (const [url, words] of [
    [`/api/bookings/guests?search=${"a".repeat(101)}`, /100 characters at most/i],
    ["/api/bookings/guests?per_page=7", /rows per page must be one of/i],
    ["/api/bookings/guests?order=sideways", /asc or desc/i],
  ]) {
    const res = await admin.get(url);
    assert.equal(res.status, 400, url);
    assert.match(String(res.body.message), words, url);
  }
});
