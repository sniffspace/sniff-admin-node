// CHANGE-2826 - the booking calendar (myAdmin's booking_calendar): rights, every
// query's validation, the exact SQL and bound values of the month and day reads,
// the day's rows in the list's own shape, and the access-code rule (masked copies
// until the code; the sign-in store never asked while hidden). SQL is stubbed.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const { sequelize } = require("../src/bootstrap/database");
const calendar = require("../src/modules/bookings/bookings.calendar");
const { identity } = require("../src/services/identity.service");
const fakeDb = require("./_fake-db");
const { unlock: unlockIdentityAccess, access: identityAccessStore } = require("./_identity-access");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 8, name: "Spaces only", access_level: "admin", access_type: "selected" },
];
const ACTIONS = [{ id: 301, module_key: "mod_adminspace", action: "space_list" }];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const ROW = (o) => ({
  id: 47062, booking_id: "50047062", space_id: 565, space_name: "Big Yard", booking_date: "2026-11-02", checkin_time: "09:00 am", checkout_time: "11:00 am", booking_time_zone: "AEDT",
  day_upcoming: 1, day_completed: 0, day_cancelled: 1, booking_status: "1", user_id: 700, user_name: "Donna", space_owner_id: 501, space_owner_name: "Sarah", total_price: "21.00", service_fee: "1.00", discountamout: 0,
  paid_from_wallet: "0.00", payment_method: "1", booking_created_dt: "2026-10-23 22:15:00", cancel_by: null, isinvitation: "0", ref_id: 0, ref_booking_id: 0,
  guest_masked_email: "do***@e****.com", host_masked_email: "sa***@e****.com", guest_firstname: "Donna", host_firstname: "Sarah", dogs: 2, guest_reviewed: 0, host_reviewed: 1, ...o,
});

let db;
let sqls;
let lookups;
let listReads;
const saved = {};
beforeEach(() => {
  authHelper.resetLockouts();
  identityAccessStore._reset();
  sqls = [];
  lookups = [];
  listReads = [];
  saved.query = sequelize.query;
  sequelize.query = async (sql, options = {}) => {
    const text = String(sql);
    sqls.push({ sql: text.replace(/\s+/g, " ").trim(), replacements: options.replacements || {} });
    if (text.includes("is_deleted <> 0")) return [[{ id: 99 }], []];
    if (text.includes("GROUP BY d")) return [[{ d: "2026-11-02", upcoming: 2, completed: 0, cancelled: 1 }, { d: "2026-11-15", upcoming: 0, completed: 3, cancelled: 0 }], []];
    if (text.includes("STR_TO_DATE(b.checkin_time")) return [[ROW(), ROW({ id: 47063, booking_id: "50047063", checkin_time: "01:00 pm", booking_status: "3", cancel_by: "guest" })].slice(0, options.replacements.limit), []];
    return [[], []];
  };
  Object.assign(saved, { lookup: identity.lookup, forList: identity.forList, check: laravel.checkEmailPassword });
  const realOf = (ids) => new Map(ids.map((i) => [Number(i), { lastname: Number(i) === 700 ? "Evans" : "O'Brien", email: `p${i}@example.com`, mobile: "0400 000 000" }]));
  identity.lookup = async (ids) => {
    lookups.push(ids);
    return { ok: true, byId: realOf(ids) };
  };
  /* The day is a list: after the code it reads its people through identity.forList (owner, 4 Dec 2026). */
  identity.forList = async (ids) => {
    listReads.push(ids.map(Number));
    return { ok: true, byId: realOf(ids), pending: new Set() };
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
  identity.forList = saved.forList;
  laravel.checkEmailPassword = saved.check;
});

const as = async (id, { withAccessCode = true } = {}) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  if (withAccessCode) unlockIdentityAccess(token);
  return { get: (url) => request(app).get(url).set("Authorization", `Bearer ${token}`) };
};

test("rights: signed out 401; no booking right 403; bookings.view reads both; the word calendar never reads as a booking id", async () => {
  assert.equal((await request(app).get("/api/bookings/calendar/month?month=2026-11")).status, 401);
  const spacesOnly = await as(4);
  assert.equal((await spacesOnly.get("/api/bookings/calendar/month?month=2026-11")).status, 403);
  assert.equal((await spacesOnly.get("/api/bookings/calendar/day?date=2026-11-02")).status, 403);
  const admin = await as(1);
  assert.equal((await admin.get("/api/bookings/calendar/month?month=2026-11")).status, 200);
  assert.equal((await admin.get("/api/bookings/calendar/day?date=2026-11-02")).status, 200);
});

test("validation: month, day, status and state each refuse a bad value in plain words", async () => {
  const admin = await as(1);
  for (const [url, words] of [
    ["/api/bookings/calendar/month", /choose a month/i],
    ["/api/bookings/calendar/month?month=2026-13", /look like 2026-11/i],
    ["/api/bookings/calendar/month?month=11-2026", /look like 2026-11/i],
    ["/api/bookings/calendar/month?month=2026-11&status=paid", /must be one of upcoming, cancelled, completed/i],
    ["/api/bookings/calendar/month?month=2026-11&state=XX", /must be one of NSW, VIC/i],
    ["/api/bookings/calendar/day", /choose a day/i],
    ["/api/bookings/calendar/day?date=2026-02-30", /real date/i],
    ["/api/bookings/calendar/day?date=2026-11-02&status=upcoming&status=upcoming", /./],
  ]) {
    const res = await admin.get(url);
    assert.equal(res.status, 400, url);
    assert.match(String(res.body.message), words, url);
  }
});

test("month: one grouped read on the status + date index, every status by default, deleted rows out; December rolls to January", async () => {
  const res = await (await as(1)).get("/api/bookings/calendar/month?month=2026-12");
  assert.equal(res.status, 200);
  const q = sqls.find((s) => s.sql.includes("GROUP BY d"));
  assert.match(q.sql, /FORCE INDEX \(idx_booking_status_date\)/);
  assert.match(q.sql, /b\.booking_status IN \(:statuses\) AND b\.id NOT IN \(:deletedIds\) AND b\.booking_date >= :from AND b\.booking_date < :next/);
  assert.deepEqual(q.replacements.statuses, ["1", "3", "4"]);
  assert.deepEqual(q.replacements.deletedIds, [99]);
  assert.equal(q.replacements.from, "2026-12-01");
  assert.equal(q.replacements.next, "2027-01-01");
  assert.doesNotMatch(q.sql, /stateSpellings/);
  const d = res.body.data;
  assert.equal(d.month, "2026-12");
  assert.deepEqual(d.days, [
    { date: "2026-11-02", upcoming: 2, completed: 0, cancelled: 1 },
    { date: "2026-11-15", upcoming: 0, completed: 3, cancelled: 0 },
  ]);
  assert.deepEqual(d.totals, { upcoming: 2, completed: 3, cancelled: 1 });
  assert.match(d.today, /^\d{4}-\d{2}-\d{2}$/, "today on the site clock, as a day key");
});

test("month and day: the status and state filters reach SQL as bound values (every spelling of the state)", async () => {
  await (await as(1)).get("/api/bookings/calendar/month?month=2026-11&status=upcoming&status=completed&state=nsw");
  const q = sqls.find((s) => s.sql.includes("GROUP BY d"));
  assert.deepEqual(q.replacements.statuses, ["1", "3", "4"], "the month counts every status for its tabs in one query");
  assert.match(q.sql, /b\.space_id IN \(SELECT s\.id FROM dtm_spaces s WHERE LOWER\(TRIM\(s\.state\)\) IN \(:stateSpellings\)\)/);
  assert.deepEqual(q.replacements.stateSpellings, ["nsw", "new south wales"]);
  sqls = [];
  await (await as(1)).get("/api/bookings/calendar/day?date=2026-11-02&status=cancelled&state=WA");
  const d = sqls.find((s) => s.sql.includes("STR_TO_DATE"));
  assert.deepEqual(d.replacements.statuses, ["3"]);
  assert.deepEqual(d.replacements.stateSpellings, ["wa", "western australia"]);
});

test("day: that day only, in visit-time order, capped; rows in the list's own shape, real details after the code (owner, 4 Dec 2026)", async () => {
  const res = await (await as(1)).get("/api/bookings/calendar/day?date=2026-11-02");
  assert.equal(res.status, 200);
  const q = sqls.find((s) => s.sql.includes("STR_TO_DATE"));
  assert.match(q.sql, /FORCE INDEX \(idx_booking_status_date\)/);
  assert.match(q.sql, /b\.booking_date >= :day AND b\.booking_date < :next ORDER BY STR_TO_DATE\(b\.checkin_time, '%l:%i %p'\), b\.id LIMIT :limit/);
  assert.equal(q.replacements.day, "2026-11-02");
  assert.equal(q.replacements.next, "2026-11-03");
  assert.equal(q.replacements.limit, 500);
  const d = res.body.data;
  assert.equal(d.date, "2026-11-02");
  assert.equal(d.total, 2);
  assert.equal(d.truncated, false);
  /* Owner, 4 Dec 2026 (replacing the 26 Nov rule): after the code the day shows real details too, until the window ends. */
  assert.equal(d.identity_revealed, true);
  assert.equal(d.identity_pending, 0);
  const [up, cancelled] = d.rows;
  assert.equal(up.code, "50047062");
  assert.equal(up.status, "upcoming");
  assert.equal(up.from, "09:00 am");
  assert.equal(up.guest.name, "Donna Evans");
  assert.equal(up.guest.email, "p700@example.com");
  assert.equal(up.guest.identity, "ok");
  assert.equal(up.host.name, "Sarah O'Brien");
  assert.equal(up.dogs, 2);
  assert.equal(up.paid_cents, 2100);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.cancelled_by, "guest");
  assert.equal(listReads.length, 1, "one read for the day's people");
  assert.deepEqual(lookups, [], "a list never uses the read of a record page");
});

test("CHANGE-2820: without the access code the day shows the booking's masked copies and never asks the store", async () => {
  const res = await (await as(1, { withAccessCode: false })).get("/api/bookings/calendar/day?date=2026-11-02");
  assert.equal(res.status, 200);
  const d = res.body.data;
  assert.equal(d.identity_revealed, false);
  assert.equal(d.rows[0].guest.name, "Donna");
  assert.equal(d.rows[0].guest.email, "do***@e****.com");
  assert.equal(d.rows[0].guest.identity, "masked");
  assert.equal(d.rows[0].host.identity, "masked");
  assert.deepEqual(lookups, []);
  assert.deepEqual(listReads, [], "nothing is read before the code");
  assert.doesNotMatch(JSON.stringify(d), /Evans|O'Brien|example\.com/);
});

test("the day panel says when it is cut off, so the list page is used for the rest", async () => {
  process.env.BOOKING_CALENDAR_DAY_MAX = "1";
  try {
    const res = await (await as(1)).get("/api/bookings/calendar/day?date=2026-11-02");
    assert.equal(res.body.data.truncated, true);
    assert.equal(sqls.find((s) => s.sql.includes("STR_TO_DATE")).replacements.limit, 1);
  } finally {
    delete process.env.BOOKING_CALENDAR_DAY_MAX;
  }
});

test("helpers: month bounds and the next day across month and year ends", () => {
  assert.deepEqual(calendar.monthBounds("2026-02"), { from: "2026-02-01", next: "2026-03-01" });
  assert.deepEqual(calendar.monthBounds("2026-12"), { from: "2026-12-01", next: "2027-01-01" });
  assert.equal(calendar.nextDay("2026-02-28"), "2026-03-01");
  assert.equal(calendar.nextDay("2028-02-28"), "2028-02-29");
  assert.equal(calendar.nextDay("2026-12-31"), "2027-01-01");
});
