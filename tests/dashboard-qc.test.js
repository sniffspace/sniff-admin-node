// Dashboard QC: filters, periods and their comparisons, the cache and single
// flight, one failing tile never failing the page, permissions, and the SQL's
// own safety properties (index forced, time limit, zero dates skipped).
// The queries are stubbed here; their numbers were proven against the live copy
// with independent SQL (CHANGE log 2026-10-24).
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const queries = require("../src/modules/dashboard/dashboard.queries");
const helper = require("../src/modules/dashboard/dashboard.helper");
const fakeDb = require("./_fake-db");

const SQL = fs.readFileSync(path.join(__dirname, "..", "src", "modules", "dashboard", "dashboard.queries.js"), "utf8");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 7, name: "Operator", access_level: "admin", access_type: "selected" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });

let db;
let calls;
const realQueries = { ...queries };
const realCheck = laravel.checkEmailPassword;
const realToday = helper.clock.today;

const stubQueries = (overrides = {}) => {
  calls = [];
  const record = (name, value) => async (args) => {
    calls.push({ name, args });
    return typeof value === "function" ? value(args) : value;
  };
  Object.assign(queries, {
    customers: record("customers", { total: 10, verified: 7, unverified: 3, joined_in_period: 2 }),
    dogs: record("dogs", { total: 5, active: 3, suspended: 1, inactive: 1, vaccination_due: 2 }),
    spaces: record("spaces", { total: 4, live: 3, not_live: 1, drafts: 1 }),
    bookings: record("bookings", { upcoming: 6, upcoming_in_period: 3, past_date_confirmed: 1, completed_in_period: 9, cancelled_in_period: 2 }),
    money: record("money", { bookings: 9, commission_cents: 4500, sales_cents: 22500 }),
    incomeByMonth: record("incomeByMonth", [{ month: 3, bookings: "4", commission_cents: "2000", sales_cents: "10000" }]),
    topSpaces: record("topSpaces", [{ id: 2, label: "North Park", count: 7 }, { id: 4, label: "South Yard", count: 2 }]),
    incomeYears: record("incomeYears", { first: 2021, last: 2026 }),
    ...overrides,
  });
};

beforeEach(() => {
  helper.clearCache();
  authHelper.resetLockouts();
  helper.clock.today = () => "2026-10-09";
  stubQueries();
  db = fakeDb.install({ Roll: ROLES, User: [person(1, 1), person(3, 7)], ModuleAction: [{ id: 152, module_key: "mod_adminspace", action: "space_list" }], RollAction: [{ roll_id: 7, action_id: 152 }] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  Object.assign(queries, realQueries);
  laravel.checkEmailPassword = realCheck;
  helper.clock.today = realToday;
  delete process.env.DASHBOARD_CACHE_SECONDS;
});

const tokenFor = async (id) => (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
const get = async (url, id = 1) => request(app).get(url).set("Authorization", `Bearer ${await tokenFor(id)}`);

/* ===================== access ===================== */

test("the dashboard needs a session and dashboard.view", async () => {
  assert.equal((await request(app).get("/api/dashboard")).status, 401);
  const res = await get("/api/dashboard", 3); // Operator here holds only spaces.view
  assert.equal(res.status, 403);
  assert.equal(res.body.type, "permission");
});

/* ===================== periods ===================== */

test("periods resolve to whole calendar days [from, to) and compare like for like", () => {
  const today = "2026-10-09";
  const cases = [
    ["this_month", { from: "2026-10-01", to: "2026-10-10", toInclusive: "2026-10-09" }, { from: "2026-09-01", to: "2026-09-10" }],
    ["last_month", { from: "2026-09-01", to: "2026-10-01", toInclusive: "2026-09-30" }, { from: "2026-08-01", to: "2026-08-31" }],
    ["last_30_days", { from: "2026-09-10", to: "2026-10-10", toInclusive: "2026-10-09" }, { from: "2026-08-11", to: "2026-09-10" }],
    ["this_year", { from: "2026-01-01", to: "2026-10-10", toInclusive: "2026-10-09" }, { from: "2025-01-01", to: "2025-10-10" }],
  ];
  for (const [period, expected, previous] of cases) {
    const range = helper.resolvePeriod({ period }, today);
    assert.deepEqual({ from: range.from, to: range.to, toInclusive: range.toInclusive }, expected, period);
    assert.deepEqual(helper.previousPeriod(range), previous, `${period} comparison`);
  }
  const custom = helper.resolvePeriod({ period: "custom", from: "2026-02-01", to: "2026-02-28" }, today);
  assert.deepEqual([custom.from, custom.to], ["2026-02-01", "2026-03-01"]);
  assert.deepEqual(helper.previousPeriod(custom), { from: "2026-01-04", to: "2026-02-01" }, "28 days immediately before");
});

test("month and year edges: 31 March compares with all of February (clamped); 29 Feb compares with up to 1 March", () => {
  const march31 = helper.resolvePeriod({ period: "this_month" }, "2027-03-31");
  assert.deepEqual(helper.previousPeriod(march31), { from: "2027-02-01", to: "2027-03-01" });
  const leap = helper.resolvePeriod({ period: "this_year" }, "2028-02-28"); // to (exclusive) = 2028-02-29
  assert.deepEqual(helper.previousPeriod(leap), { from: "2027-01-01", to: "2027-03-01" });
  const newYear = helper.resolvePeriod({ period: "last_month" }, "2027-01-15");
  assert.deepEqual([newYear.from, newYear.to], ["2026-12-01", "2027-01-01"]);
});

/* ===================== filters reach the queries ===================== */

test("GET /dashboard: default this month; every tile, the comparison and the period are returned", async () => {
  const res = await get("/api/dashboard");
  assert.equal(res.status, 200);
  const d = res.body.data;
  assert.deepEqual(d.filters, { period: "this_month", from: "2026-10-01", to: "2026-10-09", state: null });
  assert.deepEqual(d.compared_with, { from: "2026-09-01", to: "2026-09-09" });
  assert.equal(d.tiles.customers.total, 10);
  assert.equal(d.booking_outcomes.total, 14);
  assert.deepEqual(d.top_spaces.map(row => row.percent), [100, 28.6]);
  assert.equal(d.booking_outcomes.rows[1].percent, 64.3);
  assert.equal(d.tiles.money.comparison.commission, 0);
  assert.equal(d.tiles.money.current.commission_cents, 4500);
  assert.equal(d.tiles.money.previous.commission_cents, 4500);
  assert.deepEqual(d.errors, {});
  const money = calls.filter((c) => c.name === "money").map((c) => [c.args.from, c.args.to]);
  assert.deepEqual(money.sort(), [["2026-09-01", "2026-09-10"], ["2026-10-01", "2026-10-10"]]);
});

test("the state filter carries every stored spelling to the space, booking and money queries - and never to customers or dogs", async () => {
  const res = await get("/api/dashboard?period=this_year&state=nsw");
  assert.equal(res.status, 200);
  assert.equal(res.body.data.filters.state, "NSW");
  for (const name of ["spaces", "bookings", "money", "topSpaces"]) {
    for (const c of calls.filter((x) => x.name === name)) assert.deepEqual(c.args.stateSpellings, ["nsw", "new south wales"], name);
  }
  assert.equal("stateSpellings" in calls.find((c) => c.name === "customers").args, false);
  assert.equal("stateSpellings" in calls.find((c) => c.name === "dogs").args, false);
});

test("custom period: both dates required, real days only, start before end, at most 3 years; dates refused for presets", async () => {
  const bad = [
    ["period=custom", /both a start date and an end date/],
    ["period=custom&from=2026-02-01", /both a start date and an end date/],
    ["period=custom&from=2026-02-31&to=2026-03-05", /real date/],
    ["period=custom&from=2026-13-01&to=2026-12-05", /real date/],
    ["period=custom&from=26-1-1&to=2026-12-05", /real date/],
    ["period=custom&from=2026-05-01&to=2026-04-30", /on or before the end date/],
    ["period=custom&from=2020-01-01&to=2026-01-01", /3 years or less/],
    ["period=this_month&from=2026-01-01", /only used with a custom period/],
    ["period=forever", /Period must be one of/],
    ["state=XX", /State must be one of/],
    ["refresh=yes", /Refresh must be 0 or 1/],
    ["colour=red", /not allowed/],
  ];
  for (const [qs, message] of bad) {
    const res = await get(`/api/dashboard?${qs}`);
    assert.equal(res.status, 400, qs);
    assert.match(res.body.message, message, qs);
  }
  const ok = await get("/api/dashboard?period=custom&from=2026-02-01&to=2026-02-28");
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.data.filters, { period: "custom", from: "2026-02-01", to: "2026-02-28", state: null });
});

/* ===================== cache, single flight, refresh ===================== */

test("cache: a second request is served from memory; ten at once run the queries ONCE", async () => {
  const token = await tokenFor(1);
  const first = await request(app).get("/api/dashboard").set("Authorization", `Bearer ${token}`);
  assert.equal(first.body.data.cached, false);
  const count = calls.length;
  const second = await request(app).get("/api/dashboard").set("Authorization", `Bearer ${token}`);
  assert.equal(second.body.data.cached, true);
  assert.equal(calls.length, count, "no query ran");

  helper.clearCache();
  calls.length = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  queries.customers = async (args) => { calls.push({ name: "customers", args }); await gate; return { total: 1, verified: 1, unverified: 0, joined_in_period: 0 }; };
  const burst = Array.from({ length: 10 }, () => request(app).get("/api/dashboard").set("Authorization", `Bearer ${token}`).then((r) => r));
  await new Promise((r) => setTimeout(r, 50));
  release();
  const results = await Promise.all(burst);
  assert.ok(results.every((r) => r.status === 200));
  assert.equal(calls.filter((c) => c.name === "customers").length, 1, "one query for ten simultaneous admins");
});

test("refresh=1 recomputes only data older than 10 seconds; different filters are cached separately", async () => {
  const token = await tokenFor(1);
  const go = (qs) => request(app).get(`/api/dashboard${qs}`).set("Authorization", `Bearer ${token}`);
  await go("");
  const base = calls.length;
  assert.equal((await go("?refresh=1")).body.data.cached, true, "too fresh to refresh");
  assert.equal(calls.length, base);

  const realNow = Date.now;
  Date.now = () => realNow() + 11 * 1000;
  try {
    assert.equal((await go("?refresh=1")).body.data.cached, false, "older than 10 s: recomputed");
  } finally {
    Date.now = realNow;
  }
  const afterRefresh = calls.length;
  await go("?state=WA");
  assert.ok(calls.length > afterRefresh, "a different filter is a different cache entry");
});

/* ===================== failure isolation ===================== */

test("one failing tile is null with a plain message; the rest still answer; a timeout says to shorten the period", async () => {
  stubQueries({
    dogs: async () => { throw new Error("Query execution was interrupted, maximum statement execution time exceeded"); },
    spaces: async () => { throw new Error("ECONNRESET"); },
  });
  const res = await get("/api/dashboard");
  assert.equal(res.status, 200);
  assert.equal(res.body.data.tiles.dogs, null);
  assert.equal(res.body.data.tiles.spaces, null);
  assert.equal(res.body.data.tiles.customers.total, 10);
  assert.match(res.body.data.errors.dogs, /took too long.*shorter period/);
  assert.equal(res.body.data.errors.spaces, "This number could not be loaded.");
  assert.equal(JSON.stringify(res.body).includes("ECONNRESET"), false, "no driver text reaches the screen");
});

/* ===================== income chart ===================== */

test("GET /dashboard/income: twelve months always, missing months are zero, totals add up, years for the selector", async () => {
  const res = await get("/api/dashboard/income?year=2026");
  assert.equal(res.status, 200);
  const d = res.body.data;
  assert.equal(d.months.length, 12);
  assert.deepEqual(d.months[2], { month: 3, bookings: 4, commission_cents: 2000, sales_cents: 10000 });
  assert.deepEqual(d.months[0], { month: 1, bookings: 0, commission_cents: 0, sales_cents: 0 });
  assert.deepEqual(d.totals, { bookings: 4, commission_cents: 2000, sales_cents: 10000 });
  assert.deepEqual(d.years, { first: 2021, last: 2026 });
  const call = calls.find((c) => c.name === "incomeByMonth");
  assert.deepEqual([call.args.from, call.args.to], ["2026-01-01", "2027-01-01"]);
  assert.equal((await get("/api/dashboard/income")).body.data.year, 2026, "defaults to this year");
  for (const qs of ["year=1999", "year=abc", "year=2026&state=XX"]) assert.equal((await get(`/api/dashboard/income?${qs}`)).status, 400, qs);
});

/* ===================== the SQL's own safety ===================== */

test("SQL safety: every booking/money read forces the (status, date) index, every statement has a time limit, zero dates are skipped", () => {
  const bookingReads = SQL.match(/FROM dtm_booking b(?! FORCE)/g) || [];
  assert.deepEqual(bookingReads, [], "no booking read may go without FORCE INDEX (idx_booking_status_date)");
  assert.match(SQL, /MAX_EXECUTION_TIME\(\$\{timeoutMs\(\)\}\)/);
  assert.match(SQL, /sql\.replace\("SELECT", `SELECT \$\{hint\(\)\}`\)/, "the hint is put on every statement by the one select()");
  assert.equal((SQL.match(/booking_date >= '2000-01-01'/g) || []).length, 2, "both ends of the year range skip 0000-00-00");
  assert.doesNotMatch(SQL, /SUM\(b\.booking_status = /, "no single pass over the whole bookings table");
  assert.doesNotMatch(SQL, /\$\{(from|to|today|monthEnd|state|stateSpellings|year|status)\}/, "values are bound, never pasted into SQL");
  assert.doesNotMatch(SQL, /'\$\{/, "no interpolated value inside a quoted SQL literal");
});
