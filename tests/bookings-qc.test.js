// Bookings QC: who may read and export, every filter's validation and its exact
// SQL, the one-pass total, the deleted-id and booking-number shortcuts, the record
// page and the host-earnings formula. SQL is stubbed here; the filters, sorts and
// money are proven on the live copy against independent SQL and the app's own
// calculateHostTransaction (CHANGE log).
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const { sequelize } = require("../src/bootstrap/database");
const bq = require("../src/modules/bookings/bookings.queries");
const helper = require("../src/modules/bookings/bookings.helper");
const refundsModule = require("../src/modules/bookings/bookings.refunds");
const { identity } = require("../src/services/identity.service");
const fakeDb = require("./_fake-db");
const { unlock: unlockIdentityAccess, access: identityAccessStore } = require("./_identity-access");

const { queries, buildWhere } = bq;
const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 7, name: "Booking viewer", access_level: "admin", access_type: "selected" },
  { id: 8, name: "Spaces only", access_level: "admin", access_type: "selected" },
];
const ACTIONS = [
  { id: 300, module_key: "mod_adminbooking", action: "booking_list" },
  { id: 301, module_key: "mod_adminspace", action: "space_list" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const ROW = (o) => ({
  id: 47062, booking_id: "50047062", space_id: 565, space_name: "Big Yard", booking_date: "2026-11-02", checkin_time: "09:00 am", checkout_time: "11:00 am", booking_time_zone: "AEDT",
  booking_status: "1", user_id: 700, user_name: "Donna", space_owner_id: 501, space_owner_name: "Sarah", total_price: "21.00", service_fee: "1.00", discountamout: 0,
  paid_from_wallet: "0.00", payment_method: "1", booking_created_dt: "2026-10-23 22:15:00", cancel_by: null, isinvitation: "0", ref_id: 0, ref_booking_id: 0,
  guest_firstname: "Donna", host_firstname: "Sarah", dogs: 2, guest_reviewed: 0, host_reviewed: 1, ...o,
});

let db;
let calls;
const saved = {};
beforeEach(() => {
  authHelper.resetLockouts();
  calls = [];
  for (const k of ["list", "count", "exportChunk"]) saved[k] = queries[k];
  identityAccessStore._reset();
  saved.refundOf = refundsModule.refundOf;
  refundsModule.refundOf = async () => null;
  queries.list = async (filters, paging) => {
    calls.push({ name: "list", filters, paging });
    return { rows: [ROW(), ROW({ id: 47061, booking_id: "50047061", booking_status: "3", cancel_by: "host", discountamout: 3, payment_method: "0" })], total: 2, byStatus: [{ status: "1", n: 1 }, { status: "3", n: 1 }] };
  };
  Object.assign(saved, { lookup: identity.lookup, search: identity.search, check: laravel.checkEmailPassword });
  identity.lookup = async (ids) => ({ ok: true, byId: new Map(ids.map((i) => [Number(i), { lastname: i === 700 ? "Evans" : "O'Brien", email: `p${i}@example.com`, mobile: "0400 000 000" }])) });
  identity.search = async (text) => {
    calls.push({ name: "search", text });
    return { ok: true, ids: [700], more: false };
  };
  db = fakeDb.install({
    Roll: ROLES,
    ModuleAction: ACTIONS,
    RollAction: [{ roll_id: 7, action_id: 300 }, { roll_id: 8, action_id: 301 }],
    User: [person(1, 1), person(3, 7), person(4, 8)],
  });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  for (const k of ["list", "count", "exportChunk"]) queries[k] = saved[k];
  refundsModule.refundOf = saved.refundOf;
  Object.assign(identity, { lookup: saved.lookup, search: saved.search });
  laravel.checkEmailPassword = saved.check;
});

/* CHANGE-2820 - real surnames / emails need the access code; `as()` has entered it.
   The masked state (without a code) is covered in its own test below. */
const as = async (id, { withAccessCode = true } = {}) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  if (withAccessCode) unlockIdentityAccess(token);
  return { get: (url) => request(app).get(url).set("Authorization", `Bearer ${token}`) };
};

test("rights: signed out 401; no booking right 403; booking_list reads but cannot export", async () => {
  assert.equal((await request(app).get("/api/bookings")).status, 401);
  const spacesOnly = await as(4);
  assert.equal((await spacesOnly.get("/api/bookings")).status, 403);
  assert.equal((await spacesOnly.get("/api/bookings/47062")).status, 403);
  const viewer = await as(3);
  assert.equal((await viewer.get("/api/bookings")).status, 200);
  assert.equal((await viewer.get("/api/bookings/export.csv")).status, 403);
});

test("list: rows in the app's words, status counts and paging; real surnames after the access code, masked copies before it", async () => {
  /* Owner, 4 Dec 2026: after the code a list shows real details too, read through identity.forList (the record
     page's read is never used for a list). */
  const savedForList = identity.forList;
  identity.forList = async (ids) => ({
    ok: true,
    byId: new Map(ids.map((i) => [Number(i), { lastname: i === 700 ? "Evans" : "O'Brien", email: `p${i}@example.com`, mobile: "0400 000 000" }])),
    pending: new Set(),
  });
  let res;
  let masked;
  try {
    res = await (await as(1)).get("/api/bookings?per_page=10&page=1");
    masked = await (await as(1, { withAccessCode: false })).get("/api/bookings?per_page=10&page=1");
  } finally {
    identity.forList = savedForList;
  }
  assert.equal(res.status, 200);
  assert.equal(res.body.success, "1");
  const [up, cancelled] = res.body.data.rows;
  assert.equal(res.body.data.identity_revealed, true);
  assert.equal(up.guest.name, "Donna Evans");
  assert.equal(up.guest.email, "p700@example.com");
  assert.equal(up.guest.identity, "ok");
  assert.equal(up.host.name, "Sarah O'Brien");
  /* Without the code: the booking's own masked copies. */
  assert.equal(masked.body.data.identity_revealed, false);
  assert.equal(masked.body.data.rows[0].guest.name, "Donna");
  assert.equal(masked.body.data.rows[0].guest.identity, "masked");
  assert.equal(masked.body.data.rows[0].host.name, "Sarah");
  assert.equal(up.status_label, "Upcoming");
  assert.equal(up.payment_label, "Card");
  assert.equal(up.booked, "2026-10-24T09:15:00.000Z", "UTC 22:15 is 09:15 next day in Sydney (shown as stored)");
  assert.equal(up.guest_reviewed, false);
  assert.equal(up.host_reviewed, true);
  assert.equal(cancelled.cancelled_by, "host");
  assert.equal(cancelled.paid_cents, 1800, "total 21.00 less the 3.00 discount");
  assert.equal(cancelled.payment_label, "PayPal");
  assert.deepEqual(res.body.data.counts, { upcoming: 1, completed: 0, cancelled: 1, other: 0 });
  assert.equal(res.body.data.per_page, 10);
  assert.equal(calls[0].paging.limit, 10);
});

test("validation: every filter refuses a bad value with a clear message; boundaries", async () => {
  const a = await as(1);
  const bad = async (qs, message) => {
    const res = await a.get(`/api/bookings?${qs}`);
    assert.equal(res.status, 400, qs);
    if (message) assert.match(res.body.message, message, qs);
  };
  await bad("status=pending", /Status must be one of upcoming, cancelled, completed/);
  await bad("payment=cash", /Paid by must be one of/);
  await bad("cancelled_by=robot", /Cancelled by must be one of/);
  await bad("discount=half", /Discount must be one of/);
  await bad("review=maybe", /Reviews must be one of/);
  await bad("date_from=2026-02-30", /real date/);
  await bad("date_from=2026-05-02&date_to=2026-05-01", /Visit from/);
  await bad("booked_from=2026-05-02&booked_to=2026-05-01", /Booked from/);
  await bad("total_min=60&total_max=50", /minimum price/);
  await bad("total_min=-0.01", /cannot be below 0/);
  await bad("total_max=100000.01", /cannot be above 100000/);
  await bad("per_page=20", /Rows per page/);
  await bad("sort=user_email", /Sort must be one of/);
  await bad("guest_id=0", /guest id is not valid/);
  await bad(`search=${"x".repeat(101)}`, /100 characters/);
  for (const ok of ["per_page=10", "per_page=25", "per_page=100", "total_min=0", "total_max=100000", "date_from=2026-05-01&date_to=2026-05-01", `search=${"x".repeat(100)}`]) {
    assert.equal((await a.get(`/api/bookings?${ok}`)).status, 200, ok);
  }
  assert.equal((await a.get("/api/bookings/abc")).status, 400);
  assert.equal((await a.get("/api/bookings/0")).status, 400);
});

test("filters reach SQL exactly: statuses, people, money, links, reviews", () => {
  const w = buildWhere({ status: ["upcoming", "cancelled"], cancelled_by: ["host", "unknown"], payment: ["paypal", "free"], total_min: 50, total_max: 100, discount: "gift", wallet: "1", link: "friend", review: "host_missing", space_id: 372, guest_id: 700, host_id: 501 });
  assert.match(w.where, /b\.booking_status IN \(:statuses\)/);
  assert.deepEqual(w.replacements.statuses, ["1", "3"]);
  assert.match(w.where, /\(\(b\.booking_status = '3' AND b\.cancel_by IN \(:cancelledBy\)\) OR \(b\.booking_status = '3' AND \(b\.cancel_by IS NULL OR b\.cancel_by = ''\)\)\)/);
  assert.deepEqual(w.replacements.cancelledBy, ["host"]);
  assert.deepEqual(w.replacements.payments, ["0", "3"]);
  assert.match(w.where, /b\.total_price >= :totalMin AND b\.total_price <= :totalMax/);
  assert.match(w.where, /\(LOWER\(TRIM\(COALESCE\(b\.discount_type, ''\)\)\) IN \('gift', 'giftcard'\)\)/);
  assert.match(w.where, /b\.paid_from_wallet > 0/);
  assert.match(w.where, /b\.ref_id > 0/);
  assert.match(w.where, /b\.booking_status = '4' AND NOT EXISTS \(SELECT 1 FROM dtm_review r WHERE r\.booking_id = b\.id AND r\.review_type IN \(0, 2\)\)/);
  assert.deepEqual([w.replacements.space_id, w.replacements.guest_id, w.replacements.host_id], [372, 700, 501]);
  assert.doesNotMatch(buildWhere({ status: ["upcoming"] }, { skipStatus: true }).where, /booking_status/, "the tab counts ignore the status filter");
  assert.equal(buildWhere({}).where, "1 = 1", "no is_deleted column test: deleted rows go by id");
  const d = buildWhere({ deleted_ids: [5, 9] });
  assert.match(d.where, /b\.id NOT IN \(:deletedIds\)/);
  assert.match(buildWhere({ discount: "coupon" }).where, /^\(b\.discountamout > 0 AND NOT LOWER\(TRIM\(COALESCE\(b\.discount_type, ''\)\)\) IN \('gift', 'giftcard'\)\)$/);
  assert.match(buildWhere({ link: "none" }).where, /b\.isinvitation <> '1' AND \(b\.ref_id IS NULL OR b\.ref_id = 0\)/);
});

test("search: a number is a booking (never a name scan); words search names, codes and the identity index", () => {
  /* Owner, 18 Dec 2026: a code is matched anywhere, not only from its start, and every word must be found. */
  const n = buildWhere({ search: "500185", words: [{ text: "500185" }], word_codes: [[185, 197]] });
  assert.match(n.where, /\(b\.id IN \(:codeIds0\) OR b\.id = :num0\)/);
  assert.doesNotMatch(n.where, /LIKE/);
  const many = buildWhere({ search: "5", words: [{ text: "5" }] });
  assert.match(many.where, /b\.booking_id LIKE :code0 OR b\.id = :num0/, "thousands of codes keep the plain LIKE");
  assert.equal(many.replacements.code0, "%5%");
  const words = buildWhere({ search: "50%_park", words: [{ text: "50%_park", people: [700] }], word_codes: [[]] });
  assert.match(words.where, /b\.space_name LIKE :like0 COLLATE utf8mb4_unicode_ci OR b\.user_name LIKE :like0 COLLATE utf8mb4_unicode_ci OR b\.space_owner_name LIKE :like0 COLLATE utf8mb4_unicode_ci OR b\.user_id IN \(:people0\) OR b\.space_owner_id IN \(:people0\)/);
  assert.equal(words.replacements.like0, "%50\\%\\_park%", "LIKE wildcards typed by the admin are matched literally");
});

test("toFilters: booked days become UTC instants; identity searched for words and long numbers only; down = notice", async () => {
  const a = await as(1);
  await a.get("/api/bookings?booked_from=2026-10-01&booked_to=2026-10-23&date_to=2026-10-31&search=evans");
  const f = calls.find((c) => c.name === "list").filters;
  assert.equal(f.booked_from, "2026-09-30 14:00:00", "Sydney midnight 1 Oct (AEST) is 14:00 UTC the day before");
  assert.equal(f.booked_to_exclusive, "2026-10-23 13:00:00", "Sydney midnight 24 Oct (AEDT) is 13:00 UTC");
  assert.equal(f.date_to_exclusive, "2026-11-01");
  assert.deepEqual(f.words, [{ text: "evans", people: [700] }]);
  calls = [];
  await a.get("/api/bookings?search=5001");
  assert.equal(calls.filter((c) => c.name === "search").length, 0, "a short number is only a booking");
  await a.get("/api/bookings?search=0400123");
  assert.equal(calls.filter((c) => c.name === "search").length, 1, "a long number may be a mobile");
  identity.search = async () => ({ ok: false, reason: "unreachable" });
  const res = await a.get("/api/bookings?search=evans");
  assert.match(res.body.data.notice, /not available right now/);
});

test("one pass: the total is the sum of the chosen statuses; deleted ids and codes are read up front", async () => {
  queries.list = saved.list;
  const real = sequelize.query;
  const seen = [];
  bq.forgetDeleted();
  sequelize.query = async (sql, opts = {}) => {
    seen.push({ sql, r: opts.replacements });
    if (/is_deleted <> 0/.test(sql)) return [[{ id: 12 }]];
    if (/FORCE INDEX \(idx_booking_space_covering\)/.test(sql)) return [[{ id: 185 }]];
    if (/GROUP BY b\.booking_status/.test(sql)) return [[{ status: "1", n: 7 }, { status: "3", n: 2 }, { status: "4", n: 40 }]];
    return [[]];
  };
  try {
    const all = await queries.list({}, { sort: "id", order: "desc", limit: 25, offset: 0 });
    assert.equal(all.total, 49);
    const some = await queries.list({ status: ["upcoming", "cancelled"], search: "500185" }, { sort: "date", order: "asc", limit: 25, offset: 50 });
    assert.equal(some.total, 9);
    assert.equal(seen.filter((s) => /COUNT\(\*\) AS total/.test(s.sql)).length, 0, "no second COUNT scan");
    assert.equal(seen.filter((s) => /is_deleted <> 0/.test(s.sql)).length, 1, "deleted ids cached between requests");
    const page = seen.filter((s) => /FROM \(SELECT b\.id FROM dtm_booking b/.test(s.sql)).at(-1);
    assert.ok(page, "deferred join: ids first, then the page's rows");
    assert.match(page.sql, /b\.id NOT IN \(:deletedIds\)/);
    assert.match(page.sql, /b\.id IN \(:codeIds0\)/);
    assert.match(page.sql, /ORDER BY \(b\.booking_date IS NULL OR b\.booking_date < '1000-01-01'\), b\.booking_date ASC, b\.id ASC LIMIT :limit OFFSET :offset/);
    assert.deepEqual([page.r.deletedIds, page.r.codeIds0, page.r.offset], [[12], [185], 50]);
    for (const s of seen) assert.match(s.sql, /MAX_EXECUTION_TIME/, "every read has the time cap");
  } finally {
    sequelize.query = real;
    bq.forgetDeleted();
  }
});

test("host earnings: the app's formula - plain, host-liable coupon (never the guest fee), platform coupon, gift card", () => {
  const b = (o) => ({ total_price: "21.00", service_fee: "1.00", sniffspace_fee: "4.00", dog_fee: "0.00", discountamout: 0, discount_id: 0, discount_liability: "", discount_type: "", ...o });
  assert.equal(helper.hostEarnsCents(b()), 1600);
  assert.equal(helper.hostEarnsCents(b({ discount_id: 9, discount_type: "coupon", discount_liability: "2", discountamout: 3 })), 1300);
  assert.equal(helper.hostEarnsCents(b({ discount_id: 9, discount_type: "book_again", discount_liability: "2", discountamout: 50 })), 0 - 400 + 0, "capped at the price less the fee: host is left with minus the commission, as in the app");
  assert.equal(helper.hostEarnsCents(b({ discount_id: 9, discount_type: "coupon", discount_liability: "1", discountamout: 3 })), 1600, "a platform coupon costs the host nothing");
  assert.equal(helper.hostEarnsCents(b({ discount_id: 9, discount_type: "giftcard", discount_liability: "2", discountamout: 21 })), 1600);
  assert.deepEqual(helper.keyCandidates({ id: 185, booking_id: "500185B" }), [185, 500185]);
  assert.deepEqual(helper.keyCandidates({ id: 47062, booking_id: "50047062" }), [47062, 50047062]);
  assert.equal(helper.ledgerKey({ id: 197, booking_id: "500185B" }), 500197);
});

test("record: 404 for none; money, cancellation and every section; gift card counts as paid", async () => {
  const keep = {};
  const names = ["one", "dogs", "log", "reschedules", "reviews", "wallet", "hostLedger", "linked", "invitations", "chat", "giftCards"];
  for (const k of names) keep[k] = queries[k];
  const asked = {};
  const BOOKING = ROW({
    booking_status: "3", cancel_by: "admin", cancel_userid: 1, canceller_firstname: "Admin", cancel_reason: "Host&#39;s yard flooded<br>Sorry", sniffspace_fee: "4.00", dog_fee: "0", gst: "0", sub_total: "21.00",
    discount_type: "giftcard", discount_id: 4, discountamout: 21, discount_title: "558539", paid_from_other: "0", transcation_id: "pi_123", completed_at: null, is_deleted: 0, space_exists: 565, space_address: "1 Park St",
  });
  queries.one = async (id) => (id === 47062 ? BOOKING : null);
  queries.dogs = async () => [{ id: 1, dog_id: 33, dog_name: "Rex", dog_gender: "Male", dog_size: 3, dog_weight: "20", dog_cost: "0", dog_desexed: "Yes", dog_image_url: "", current_image: "https://cdn.example/rex.jpg", vaccdetailsurl: "x.pdf" }];
  queries.log = async () => [{ id: 1, booking_status: "1", total: "21.00", log_date: "2026-10-23 09:00:00" }, { id: 2, booking_status: "3", total: "20.00", log_date: "2026-10-24 10:00:00" }];
  queries.reschedules = async () => [];
  queries.reviews = async (keys) => ((asked.reviews = keys), []);
  queries.wallet = async (key) => ((asked.wallet = key), [{ id: 5, userid: 700, type: "c", description: "Credit - booking cancellation for ID 50047062", amount: "20.00", balance: "20.00", created_date: "2026-10-24 00:00:00" }]);
  queries.hostLedger = async (key) => ((asked.host = key), []);
  queries.linked = async () => [];
  queries.invitations = async () => [];
  queries.chat = async (keys) => ((asked.chat = keys), { messages: 3, last_at: "2026-10-23 01:00:00" });
  /* 3 Dec 2026: a gift-card booking also reads its card (tests/bookings-giftcards-qc.test.js covers what it shows). */
  queries.giftCards = async () => ({ cards: [], history: [] });
  try {
    const a = await as(1);
    const none = await a.get("/api/bookings/1");
    assert.equal(none.status, 404);
    assert.equal(none.body.message, "That booking does not exist.");
    const res = await a.get("/api/bookings/47062");
    assert.equal(res.status, 200);
    const d = res.body.data;
    assert.equal(d.cancellation.by_label, "An admin");
    assert.equal(d.cancellation.reason, "Host's yard flooded\nSorry");
    assert.equal(d.guest.mobile, "0400 000 000");
    assert.equal(d.money.paid_cents, 0);
    assert.equal(d.money.gift_card_cents, 2100);
    assert.equal(d.money.host_earns_cents, 1600);
    assert.equal(d.money.sniffspace_keeps_cents, 500, "a gift card was paid for when it was bought - never a negative keep");
    assert.equal(d.dogs[0].size, "Intermediate (12-27kg)");
    assert.equal(d.dogs[0].photo, "https://cdn.example/rex.jpg");
    assert.deepEqual(d.timeline.map((t) => t.label), ["Booked", "Cancelled"]);
    assert.equal(d.chat.messages, 3);
    assert.deepEqual(asked.reviews, [47062, 50047062], "reviews and chats by every key the app accepts");
    assert.equal(asked.wallet, 50047062, "money rows by the booking code");
    assert.equal(asked.host, 50047062);
  } finally {
    for (const k of names) queries[k] = keep[k];
  }
});

test("export: needs bookings.export; empty 404; too many 400; formula cells neutralised", async () => {
  const a = await as(1);
  queries.count = async () => 0;
  assert.equal((await a.get("/api/bookings/export.csv")).status, 404);
  queries.count = async () => 100001;
  const many = await a.get("/api/bookings/export.csv");
  assert.equal(many.status, 400);
  assert.match(many.body.message, /100,001 bookings match/);
  queries.count = async () => 1;
  queries.exportChunk = async () => [ROW({ space_name: "=HYPERLINK(1)", sub_total: "21.00", sniffspace_fee: "4.00", dog_fee: 0, discount_title: "", cancel_reason: "" })];
  const res = await a.get("/api/bookings/export.csv");
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /text\/csv/);
  const text = res.text.replace(/^﻿/, "");
  assert.match(text.split("\r\n")[0], /^"Booking ID","Booking number","Status","Visit date"/);
  assert.match(text, /"'=HYPERLINK\(1\)"/);
  assert.match(text, /"Donna"/, "the booking's own copy");
  assert.doesNotMatch(text, /Evans|p700@example\.com/, "an export stays masked even after the code (owner, 26 Nov 2026)");
  assert.match(text, /"16\.00"/, "host earns");
});

/* BUG-2806: the old site left visits dated 0000-00-00 (live: 9). The driver hands them over as an
   Invalid Date, and Invalid Date.toISOString() threw - "Something went wrong" on the oldest-first sort. */
test("BUG-2806: a zero visit date is no date - never a crash; empty dates sort last; date filters skip them", async () => {
  const zero = new Date("0000-00-00");
  assert.ok(Number.isNaN(zero.getTime()), "the driver's shape for a zero date");
  queries.list = async () => ({ rows: [ROW({ booking_date: zero, booking_created_dt: zero })], total: 1, byStatus: [{ status: "4", n: 1 }] });
  const res = await (await as(1)).get("/api/bookings?sort=date&order=asc");
  assert.equal(res.status, 200, res.body.message);
  assert.equal(res.body.data.rows[0].date, null);
  assert.equal(res.body.data.rows[0].booked, null);
  const sortSql = [];
  const real = sequelize.query;
  bq.forgetDeleted();
  sequelize.query = async (sql) => (sortSql.push(sql), /GROUP BY/.test(sql) ? [[{ status: "4", n: 1 }]] : [[]]);
  try {
    queries.list = saved.list;
    await queries.list({}, { sort: "date", order: "asc", limit: 25, offset: 0 });
    assert.match(sortSql.find((s) => /FROM \(SELECT b\.id/.test(s)), /ORDER BY \(b\.booking_date IS NULL OR b\.booking_date < '1000-01-01'\), b\.booking_date ASC/);
  } finally {
    sequelize.query = real;
    bq.forgetDeleted();
  }
  assert.match(buildWhere({ date_to_exclusive: "2024-01-01" }).where, /b\.booking_date < :dateTo AND b\.booking_date >= '1000-01-01'/);
  assert.doesNotMatch(buildWhere({ date_from: "2023-01-01", date_to_exclusive: "2024-01-01" }).where, /1000-01-01/, "a from-day already leaves zero dates out");
  const { isRealDate, dayOrNull, isoOrNull, wallText } = require("../src/helpers/db-date.helper");
  for (const v of [zero, "0000-00-00", "0000-00-00 00:00:00", "2024-00-10", "2024-05-00", null, undefined, ""]) {
    assert.equal(isRealDate(v), false, String(v));
    assert.equal(dayOrNull(v), null);
    assert.equal(isoOrNull(v), null);
    assert.equal(wallText(v), "");
  }
  assert.equal(dayOrNull(new Date("2026-11-02T00:00:00Z")), "2026-11-02");
  assert.equal(dayOrNull("2026-11-02 00:00:00"), "2026-11-02");
});

test("scenarios: deleted 404; unlisted space; cancelled with no recorded canceller; a friend's booking; identity down", async () => {
  const keep = {};
  const names = ["one", "dogs", "log", "reschedules", "reviews", "wallet", "hostLedger", "linked", "invitations", "chat"];
  for (const k of names) keep[k] = queries[k];
  let row = null;
  queries.one = async () => row;
  for (const k of ["dogs", "log", "reschedules", "reviews", "wallet", "hostLedger", "invitations"]) queries[k] = async () => [];
  queries.linked = async () => [{ id: 185, booking_id: "500185", booking_status: "4", user_id: 701, user_name: "Ann", total_price: "31.00", ref_id: 0, guest_firstname: "Ann" }];
  queries.chat = async () => ({ messages: 0, last_at: null });
  try {
    const a = await as(1);
    row = ROW({ is_deleted: 1 });
    assert.equal((await a.get("/api/bookings/47062")).status, 404, "a soft-deleted booking is not shown");
    row = ROW({ booking_status: "3", cancel_by: "", cancel_userid: 0, cancel_reason: null, space_exists: null, ref_id: 185, ref_booking_id: 500185, booking_id: "500185B", is_deleted: 0, sub_total: "21.00", sniffspace_fee: "4.00", dog_fee: 0, gst: 0 });
    identity.lookup = async () => ({ ok: false, reason: "unreachable" });
    const res = await a.get("/api/bookings/47062");
    assert.equal(res.status, 200);
    const d = res.body.data;
    assert.equal(d.space.listed, false);
    assert.equal(d.cancellation.by, "unknown");
    assert.equal(d.cancellation.by_label, "Not recorded");
    assert.equal(d.cancellation.who, null);
    assert.equal(d.cancellation.reason, "");
    assert.deepEqual(d.booking.joined, { id: 185, code: "500185" });
    assert.equal(d.linked[0].relation, "joined");
    assert.equal(d.guest.identity, "unavailable");
    assert.equal(d.guest.email, null);
    assert.match(d.notice, /could not be loaded/);
    assert.equal(d.chat.messages, 0);
  } finally {
    for (const k of names) queries[k] = keep[k];
  }
});

test("scenarios: with the code, a sign-in service that is down leaves the list on its masked copies with a plain notice; an export never reads real details; a search that cannot run still stops an export", async () => {
  identity.lookup = async () => {
    throw new Error("a list or an export never uses the record page's read");
  };
  /* Owner, 4 Dec 2026: after the code a list reads its people (identity.forList); here the service is down. */
  const savedForList = identity.forList;
  let listReads = 0;
  identity.forList = async () => {
    listReads += 1;
    return { ok: false, reason: "unreachable" };
  };
  const a = await as(1);
  let res;
  try {
    res = await a.get("/api/bookings");
  } finally {
    identity.forList = savedForList;
  }
  assert.equal(listReads, 1);
  assert.equal(res.body.data.rows[0].host.identity, "masked");
  assert.equal(res.body.data.rows[0].host.name, "Sarah", "the booking's own copy");
  assert.match(res.body.data.notice, /could not be loaded/, "the admin is told why the list is masked");
  assert.equal(res.body.data.identity_pending, 0, "nothing to ask again for");
  identity.search = async () => ({ ok: false, reason: "unreachable" });
  const blocked = await a.get("/api/bookings/export.csv?search=evans");
  assert.equal(blocked.status, 503, "never export a partial search silently");
  identity.search = saved.search;
  queries.count = async () => 1;
  queries.exportChunk = async () => [ROW({ sub_total: "21.00", sniffspace_fee: "4.00", dog_fee: 0, discount_title: "", cancel_reason: "" })];
  const csv = await a.get("/api/bookings/export.csv");
  assert.equal(csv.status, 200);
  assert.doesNotMatch(csv.text, /could not be loaded/, "nothing real is read, so nothing can fail to load");
});

test("scenarios: every status code of the bookings routes", async () => {
  const a = await as(1);
  assert.equal((await a.get("/api/bookings")).status, 200);
  assert.equal((await a.get("/api/bookings?status=nope")).status, 400);
  assert.equal((await request(app).get("/api/bookings/47062")).status, 401);
  assert.equal((await (await as(4)).get("/api/bookings/47062")).status, 403);
  const keep = queries.one;
  queries.one = async () => null;
  try {
    assert.equal((await a.get("/api/bookings/47062")).status, 404);
  } finally {
    queries.one = keep;
  }
  queries.list = async () => {
    throw new Error("Query execution was interrupted, maximum statement execution time exceeded");
  };
  const slow = await a.get("/api/bookings?payment=paypal");
  assert.equal(slow.status, 503, "the time limit is a clear answer, not a crash");
  assert.equal(slow.body.type, "too_slow");
  assert.match(slow.body.message, /took too long\. Narrow it with a visit date range or a status/);
  queries.count = async () => {
    throw new Error("maximum statement execution time exceeded");
  };
  assert.equal((await a.get("/api/bookings/export.csv")).status, 503);
  queries.list = async () => {
    throw new Error("connect ECONNREFUSED");
  };
  const down = await a.get("/api/bookings");
  assert.equal(down.status, 500);
  assert.equal(down.body.success, "0");
  assert.doesNotMatch(JSON.stringify(down.body), /SELECT|dtm_booking|ECONNREFUSED/, "no SQL or internals in the answer");
});

test("CHANGE-2820: without the access code, names and emails are the booking's masked copies and the store is not asked; with it, the list shows them in full (owner, 4 Dec 2026)", async () => {
  let lookups = 0;
  let listReads = 0;
  const savedForList = identity.forList;
  identity.forList = async (ids) => {
    listReads += 1;
    return { ok: true, byId: new Map(ids.map((i) => [Number(i), { lastname: "REALSURNAME", email: "real@example.test", mobile: "0400000000" }])), pending: new Set() };
  };
  identity.lookup = async (ids) => {
    lookups += 1;
    return { ok: true, byId: new Map(ids.map((i) => [Number(i), { lastname: "REALSURNAME", email: "real@example.test", mobile: "0400000000" }])) };
  };
  queries.list = async () => ({
    rows: [ROW({ user_name: "Donna E****", space_owner_name: "Sarah O****", guest_masked_email: "do****@e****.com", host_masked_email: "sa****@e****.com" })],
    total: 1,
    byStatus: [{ status: "1", n: 1 }],
  });

  const masked = await as(1, { withAccessCode: false });
  const res = await masked.get("/api/bookings");
  assert.equal(res.status, 200);
  const row = res.body.data.rows[0];
  assert.equal(row.guest.name, "Donna E****");
  assert.equal(row.guest.email, "do****@e****.com");
  assert.equal(row.guest.identity, "masked");
  assert.equal(row.host.name, "Sarah O****");
  assert.equal(res.body.data.identity_revealed, false);
  assert.equal(lookups, 0, "the sign-in store is not touched while masked");
  assert.doesNotMatch(JSON.stringify(res.body), /REALSURNAME|real@example\.test|0400000000/);

  assert.equal(listReads, 0, "nor through the list's read");

  /* Owner, 4 Dec 2026: after the code a list shows real details too, until the window ends - read through the
     list's own read (identity.forList), never the record page's. This replaces the 26 Nov rule (lists masked). */
  try {
    const real = await as(1);
    const res2 = await real.get("/api/bookings");
    assert.equal(res2.body.data.rows[0].guest.name, "Donna REALSURNAME");
    assert.equal(res2.body.data.rows[0].guest.email, "real@example.test");
    assert.equal(res2.body.data.rows[0].guest.identity, "ok");
    assert.equal(res2.body.data.identity_revealed, true);
    assert.equal(res2.body.data.identity_pending, 0);
    assert.equal(listReads, 1);
    assert.equal(lookups, 0, "the record page's read is not used for a list");
  } finally {
    identity.forList = savedForList;
  }
});

/*
 * CHANGE (owner, 30 Nov 2026: the wallet and host earnings on a booking's page must show the
 * newest entry first) - the ledgers are read oldest-first, which is the order anything that
 * walks them chronologically relies on, so they are turned round only when the page's answer is
 * built. An entry a cancellation or refund has just written is the first line the admin sees.
 */
test("record: the guest wallet and the host earnings are listed newest first", async () => {
  const keep = {};
  const names = ["one", "dogs", "log", "reschedules", "reviews", "wallet", "hostLedger", "linked", "invitations", "chat"];
  for (const k of names) keep[k] = queries[k];
  queries.one = async (id) => (id === 47062 ? ROW({ booking_status: "3" }) : null);
  for (const k of ["dogs", "log", "reschedules", "reviews", "linked", "invitations"]) queries[k] = async () => [];
  queries.chat = async () => ({ messages: 0, last_at: null });
  /* As the database answers: oldest first (ORDER BY t.id). */
  queries.wallet = async () => [
    { id: 90001, userid: 700, type: "d", description: "Payment for Space Booking ID 50047062", amount: "21.00", balance: "0.00", created_date: "2026-10-23 09:00:00" },
    { id: 90002, userid: 700, type: "c", description: "Refund for Space Booking ID 50047062", amount: "20.00", balance: "20.00", created_date: "2026-10-24 09:00:00" },
    { id: 90003, userid: 700, type: "d", description: "Sniffspace transferred the balance to your bank account", amount: "20.00", balance: "0.00", created_date: "2026-10-25 09:00:00" },
  ];
  queries.hostLedger = async () => [
    { id: 41001, userid: 501, type: "c", description: "Booking id 50047062 Completed", amount: "16.00", balance: "116.00", is_paid: "0", paid_date: null, created_date: "2026-10-23 09:00:00", booking_id: "50047062" },
    { id: 41002, userid: 501, type: "d", description: "Refund for the Booking id 50047062 Cancelation", amount: "16.00", balance: "100.00", is_paid: "0", paid_date: null, created_date: "2026-10-24 09:00:00", booking_id: "50047062" },
  ];
  try {
    const a = await as(1);
    const res = await a.get("/api/bookings/47062");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.wallet.map((w) => w.id), [90003, 90002, 90001], "the newest wallet entry comes first");
    assert.deepEqual(res.body.data.host_ledger.map((h) => h.id), [41002, 41001], "the newest host entry comes first");
    /* Each row still carries its own figures: only the order changed. */
    assert.equal(res.body.data.wallet[0].balance_cents, 0);
    assert.equal(res.body.data.wallet[2].amount_cents, 2100);
  } finally {
    Object.assign(queries, keep);
  }
});

/*
 * BUG-3326: the old admin's "Mark as paid" stores the real moment in paid_date (its MySQL session runs on
 * Sydney time), so a host entry paid at 07:56 on 2 November in Sydney is stored 2026-11-01 20:56 UTC - the
 * client's own invoice prints "Payment Date: 02-11-2026" for it. The booking page names that Sydney day.
 */
test("record: a host entry's paid-out day is the Sydney day it was paid", async () => {
  const keep = {};
  const names = ["one", "dogs", "log", "reschedules", "reviews", "wallet", "hostLedger", "linked", "invitations", "chat"];
  for (const k of names) keep[k] = queries[k];
  queries.one = async (id) => (id === 47062 ? ROW({ booking_status: "4" }) : null);
  for (const k of ["dogs", "log", "reschedules", "reviews", "wallet", "linked", "invitations"]) queries[k] = async () => [];
  queries.chat = async () => ({ messages: 0, last_at: null });
  queries.hostLedger = async () => [
    { id: 41001, userid: 501, type: "c", description: "Booking id 50047062 Completed", amount: "16.00", balance: "116.00", is_paid: "1", paid_date: "2026-11-01 20:56:00", created_date: "2026-11-02 01:00:00", booking_id: "50047062" },
  ];
  try {
    const res = await (await as(1)).get("/api/bookings/47062");
    assert.equal(res.status, 200);
    assert.equal(res.body.data.host_ledger[0].paid_out, true);
    assert.equal(res.body.data.host_ledger[0].paid_day, "2026-11-02");
    assert.equal(res.body.data.host_ledger[0].paid_space_time, "02/11/2026, 7:56 am UTC+11:00", "the same moment on the booking's recorded offset");
  } finally {
    Object.assign(queries, keep);
  }
});

/* Owner, 18 Dec 2026: the "Paid by" filter's "Nothing to pay" is "No payment", and a row says the same. */
test("list: a booking with nothing paid through a gateway reads 'No payment'", async () => {
  queries.list = async () => ({ rows: [ROW({ payment_method: "3" })], total: 1, byStatus: [{ status: "1", n: 1 }] });
  const res = await (await as(1)).get("/api/bookings");
  assert.equal(res.status, 200);
  assert.equal(res.body.data.rows[0].payment, "free");
  assert.equal(res.body.data.rows[0].payment_label, "No payment");
});

/* Owner, 18 Dec 2026, "Booking detail page what is 'Liable'?": it is who pays for a coupon - the platform or the host
   (discount_liability 1 / 2). Every booking carries a liability value, so the record names it only for a coupon. */
test("record: 'Discount paid by' names who carries a coupon, and nothing without one", async () => {
  const keep = {};
  const names = ["one", "dogs", "log", "reschedules", "reviews", "wallet", "hostLedger", "linked", "invitations", "chat", "giftCards"];
  for (const k of names) keep[k] = queries[k];
  for (const k of ["dogs", "log", "reschedules", "reviews", "wallet", "hostLedger", "linked", "invitations"]) queries[k] = async () => [];
  queries.chat = async () => ({ messages: 0, last_at: null });
  queries.giftCards = async () => ({ cards: [], history: [] });
  const cases = [
    [{ discount_id: 9, discount_type: "coupon", discountamout: "5.00", discount_liability: "2" }, "The host"],
    [{ discount_id: 9, discount_type: "coupon", discountamout: "5.00", discount_liability: "1" }, "SniffSpace"],
    [{ discount_id: 0, discount_type: "", discountamout: 0, discount_liability: "1" }, null],
    [{ discount_id: 4, discount_type: "giftcard", discountamout: "21.00", discount_liability: "1" }, null],
  ];
  try {
    const a = await as(1);
    for (const [fields, expected] of cases) {
      queries.one = async (id) => (id === 47062 ? ROW(fields) : null);
      const res = await a.get("/api/bookings/47062");
      assert.equal(res.status, 200);
      assert.equal(res.body.data.money.liable, expected, JSON.stringify(fields));
    }
  } finally {
    Object.assign(queries, keep);
  }
});
