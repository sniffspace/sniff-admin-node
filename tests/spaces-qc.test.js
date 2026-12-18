// Spaces QC (read-only part): permissions, every filter's validation and its
// exact form, status words in the app's order, size / dog-size labels, search
// across space and host, the record, and the export's refusals. SQL stubbed;
// the counts are proven on the live copy against independent SQL (CHANGE log).
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const { queries, buildWhere } = require("../src/modules/spaces/spaces.queries");
const { identity } = require("../src/services/identity.service");
const { statusOf, sizeUnit, dogSizes } = require("../src/modules/spaces/spaces.helper");
const fakeDb = require("./_fake-db");
const { unlock: unlockIdentityAccess } = require("./_identity-access");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 7, name: "Operator", access_level: "admin", access_type: "selected" },
];
const ACTIONS = [{ id: 300, module_key: "mod_adminspace", action: "space_list" }];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const SPACE = {
  id: 565, space_id: 10565, userid: 501, name: "Big Yard", suburb: "Perth", state: "WA", postcode: "6000", hourrate: 15, additional_price: "5.00", no_of_dogs_allowed: 2,
  maxdogs: 4, timeperbooking: "3", isactive: 1, isdraft: 0, avg_rating: 4.5, total_review: 2, createddate: "2026-09-02 10:00:00", live_date: null, has_calendar: 1, host_firstname: "Sarah",
};

let db;
let calls;
const saved = {};
beforeEach(() => {
  authHelper.resetLockouts();
  calls = [];
  for (const k of ["list", "count", "one", "calendar", "bookingCounts", "lookups", "exportChunk"]) saved[k] = queries[k];
  Object.assign(saved, { lookup: identity.lookup, search: identity.search, check: laravel.checkEmailPassword });
  queries.list = async (filters, paging) => {
    calls.push({ name: "list", filters, paging });
    return { rows: [SPACE], total: 1 };
  };
  queries.one = async (id) => (id === 565 ? { ...SPACE, address: "1 Big St", spacesize: 2, spacesizeunit: "2", dog_size: "1,3,5", fencing: "Fully Fenced", fencingtype: "Wire", fencingheight: 4, activities: '["42"]', amenities: "[]", thingstoconsider: '["50"]', photourls: '["https://cdn.example/a.jpg","not-a-url"]', sunday: "0", monday: "1", tuesday: "1", wednesday: "0", thursday: "0", friday: "0", saturday: "0", is_deleted: null } : null);
  queries.calendar = async () => [{ working_hours: '{"start_time":{"Monday":["09:30 AM"],"Tuesday":["07:00 AM","01:00 PM"]},"end_time":{"Monday":["04:30 PM"],"Tuesday":["11:00 AM","05:00 PM"]}}', special_working_hours: "[]", first_available_date: "2026-01-05" }];
  queries.bookingCounts = async () => [{ status: "1", n: 2 }, { status: "4", n: 7 }, { status: "0", n: 1 }];
  queries.lookups = async () => [{ id: 42, lookupvalue: "Fetch" }, { id: 50, lookupvalue: "Other dogs nearby" }];
  identity.lookup = async (ids) => ({ ok: true, byId: new Map(ids.map((i) => [Number(i), { email: "sarah@example.com", lastname: "O'Brien", mobile: "0412345678", gender: "", unreadable: false }])) });
  identity.search = async (text) => {
    calls.push({ name: "search", text });
    return { ok: true, ids: [501, 777], more: false };
  };
  db = fakeDb.install({ Roll: ROLES, ModuleAction: ACTIONS, RollAction: [{ roll_id: 7, action_id: 300 }], User: [person(1, 1), person(3, 7), person(4, 7)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  for (const k of ["list", "count", "one", "calendar", "bookingCounts", "lookups", "exportChunk"]) queries[k] = saved[k];
  Object.assign(identity, { lookup: saved.lookup, search: saved.search });
  laravel.checkEmailPassword = saved.check;
});

/* CHANGE-2820 - the host's real name / email need the access code; `as()` has entered it. */
const as = async (id, { withAccessCode = true } = {}) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  if (withAccessCode) unlockIdentityAccess(token);
  return { get: (url) => request(app).get(url).set("Authorization", `Bearer ${token}`) };
};

test("spaces need a session and spaces.view; export needs spaces.export", async () => {
  assert.equal((await request(app).get("/api/spaces")).status, 401);
  const operator = await as(3); // space_list only
  assert.equal((await operator.get("/api/spaces")).status, 200);
  assert.equal((await operator.get("/api/spaces/export.csv")).status, 403);
});

test("the list: the app's status words, the host MASKED even after the code (owner, 26 Nov 2026), money in cents", async () => {
  const res = await (await as(1)).get("/api/spaces");
  assert.equal(res.status, 200);
  const [s] = res.body.data.rows;
  assert.equal(s.status, "live");
  assert.equal(s.status_label, "Live");
  assert.equal(s.host_identity, "masked");
  assert.doesNotMatch(JSON.stringify(res.body), /O'Brien|sarah@example\.com|0412345678/, "nothing real in a list");
  assert.equal(s.price_cents, 1500);
  assert.equal(s.extra_dog_cents, 500);
  assert.equal(s.max_hours, 3);
  assert.equal(s.rating, 4.5);
});

test("every filter reaches the query in its exact form", async () => {
  const admin = await as(1);
  const qs = "status=live&status=draft&state=nsw&host_id=501&created_from=2026-01-01&created_to=2026-01-31&live_from=2026-02-01&live_to=2026-02-28&price_min=10&price_max=20&dogs_min=3&rating_min=4&has_reviews=1&sort=price_cents&order=asc&search=yard";
  const res = await admin.get(`/api/spaces?${qs}`);
  assert.equal(res.status, 200);
  const f = calls.find((c) => c.name === "list").filters;
  assert.deepEqual(f.status, ["live", "draft"]);
  assert.deepEqual(f.state_spellings, ["nsw", "new south wales"]);
  assert.equal(f.host_id, 501);
  assert.equal(f.created_to_exclusive, "2026-02-01", "the whole last day");
  assert.equal(f.live_to_exclusive, "2026-03-01");
  assert.equal(f.price_min, 10);
  assert.equal(f.price_max, 20);
  assert.equal(f.dogs_min, 3);
  assert.equal(f.rating_min, 4);
  assert.equal(f.has_reviews, "1");
  assert.deepEqual(f.words.map((w) => w.people), [[501, 777]], "hosts found by email / surname / mobile");
  assert.equal(calls.find((c) => c.name === "list").paging.sort, "price_cents");
});

test("invalid filters are refused with a plain message", async () => {
  const admin = await as(1);
  const cases = [
    ["status=public", /Status must be one of draft, inactive, no_calendar, live/],
    ["state=XX", /State must be one of/],
    ["price_min=30&price_max=20", /minimum price must not be above the maximum/],
    ["price_min=-1", /cannot be below 0/],
    ["dogs_min=1.5", /whole number/],
    ["rating_min=6", /cannot be above 5/],
    ["created_from=2026-02-01&created_to=2026-01-01", /Created from/],
    ["created_from=2026-02-30", /./],
    ["sort=password", /./],
    ["host_id=abc", /host id is not valid/],
  ];
  for (const [qs, message] of cases) {
    const res = await admin.get(`/api/spaces?${qs}`);
    assert.equal(res.status, 400, qs);
    assert.match(res.body.message, message, qs);
  }
  assert.equal(calls.filter((c) => c.name === "list").length, 0);
});

test("buildWhere: deleted never listed; statuses OR-ed; LIKE wildcards escaped; a number also matches the id and space number", () => {
  const w = buildWhere({ status: ["live", "inactive"], search: "50%_off" });
  assert.match(w.where, /^s\.is_deleted IS NULL/);
  assert.match(w.where, /s\.isdraft = 0 AND s\.isactive = 1 AND \(EXISTS/);
  assert.match(w.where, / OR \(s\.isdraft = 0 AND s\.isactive = 0\)/);
  assert.equal(w.replacements.like0, "%50\\%\\_off%", "wildcards in the search are literal");
  const n = buildWhere({ words: [{ text: "565", people: [9] }] });
  assert.match(n.where, /s\.id = :num0 OR s\.space_id = :num0/);
  assert.match(n.where, /s\.userid IN \(:people0\)/);
});

test("search binds each word once across all fields, and needs every word (owner, 18 Dec 2026)", () => {
  const w = buildWhere({ search: "  yard   bondi  " });
  assert.deepEqual(w.replacements, { like0: "%yard%", like1: "%bondi%" });
  assert.match(w.where, /s\.state LIKE :like1/);
  assert.match(w.where, /s\.name LIKE :like0/);
  assert.match(w.where, /\) AND \(/);
});

test("a private identity match stays an alternative to the typed phrase", () => {
  const w = buildWhere({ words: [{ text: "hill" }, { text: "bondi", people: [9, 12] }] });
  assert.deepEqual(w.replacements.people1, [9, 12]);
  assert.match(w.where, / OR s\.userid IN \(:people1\)/);
});

test("statusOf follows the app's order: draft, then switched off, then calendar", () => {
  assert.equal(statusOf({ isdraft: 1, isactive: 1, has_calendar: 1 }), "draft", "a draft is born switched on");
  assert.equal(statusOf({ isdraft: 0, isactive: 0, has_calendar: 1 }), "inactive");
  assert.equal(statusOf({ isdraft: 0, isactive: 1, has_calendar: 0 }), "no_calendar");
  assert.equal(statusOf({ isdraft: 0, isactive: 1, has_calendar: 1 }), "live");
});

test("size units and dog sizes read like the app (free text understood, unknown = no word)", () => {
  assert.equal(sizeUnit("1"), "Square Metre(s)");
  assert.equal(sizeUnit("2"), "Acre(s)");
  assert.equal(sizeUnit("3"), "Hectares");
  assert.equal(sizeUnit("m2"), "Square Metre(s)", "live's 'Hectares' bug for m2 is not copied");
  assert.equal(sizeUnit("Hectare(s)"), "Hectares");
  assert.equal(sizeUnit("null"), "");
  assert.equal(sizeUnit(""), "");
  assert.deepEqual(dogSizes("1,3,5"), ["Small (2-7kg)", "Intermediate (12-27kg)", "X-Large (37+kg)"]);
  assert.deepEqual(dogSizes("9,"), []);
});

test("the record: details, lookups by name, only real photo addresses, the week with every opening, bookings by status", async () => {
  const res = await (await as(1)).get("/api/spaces/565");
  assert.equal(res.status, 200);
  const { space, calendar, bookings } = res.body.data;
  assert.equal(space.status_reason, "Guests can find and book this space.");
  assert.equal(space.size_unit, "Acre(s)");
  assert.equal(space.fence_height, "4ft high");
  assert.deepEqual(space.activities, ["Fetch"]);
  assert.deepEqual(space.things_to_consider, ["Other dogs nearby"]);
  assert.deepEqual(space.photos, ["https://cdn.example/a.jpg"]);
  assert.equal(space.host_mobile, "0412345678");
  const tue = calendar.weekly.find((d) => d.day === "Tuesday");
  assert.deepEqual(tue.times, [{ from: "07:00 AM", to: "11:00 AM" }, { from: "01:00 PM", to: "05:00 PM" }]);
  assert.equal(calendar.weekly.find((d) => d.day === "Wednesday").open, false);
  assert.deepEqual(bookings, { upcoming: 2, cancelled: 0, completed: 7, other: 1 });
  assert.equal((await (await as(1)).get("/api/spaces/999")).status, 404);
  assert.equal((await (await as(1)).get("/api/spaces/abc")).status, 400);
});

test("export: refused before any file when nothing matches or too many match", async () => {
  const admin = await as(1);
  queries.count = async () => 0;
  let res = await admin.get("/api/spaces/export.csv");
  assert.equal(res.status, 404);
  process.env.ADMIN_EXPORT_MAX_ROWS = "10";
  queries.count = async () => 11;
  res = await admin.get("/api/spaces/export.csv");
  assert.equal(res.status, 400);
  assert.match(res.body.message, /11 spaces match/);
  delete process.env.ADMIN_EXPORT_MAX_ROWS;
  queries.count = async () => 1;
  queries.exportChunk = async (f, { afterId }) => (afterId ? [] : [{ ...SPACE, address: "1 Big St", spacesize: 2, spacesizeunit: "1" }]);
  res = await admin.get("/api/spaces/export.csv?status=live");
  assert.equal(res.status, 200);
  const lines = res.text.replace(/^﻿/, "").trim().split("\r\n");
  assert.equal(lines.length, 2);
  assert.match(lines[1], /"Big Yard","Live"/);
  assert.doesNotMatch(lines[1], /O'Brien|sarah@example\.com|0412345678/, "an export stays masked even after the code (owner, 26 Nov 2026)");
  assert.match(lines[1], /"15\.00","2","5\.00","4","3","2 Square Metre\(s\)"/);
});

test("rating filter: only a space that shows a rating can match it - one with no reviews shows none (filter audit, 18 Dec 2026)", () => {
  // Staging space 406 holds avg_rating 4 with no reviews: the list shows "—", so "Rating at least 4" must not bring it.
  const { where, replacements } = buildWhere({ rating_min: 4 });
  assert.match(where, /s\.total_review > 0 AND s\.avg_rating >= :ratingMin/);
  assert.equal(replacements.ratingMin, 4);
});
