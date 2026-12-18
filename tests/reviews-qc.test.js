// Reviews QC: every filter's validation and its exact SQL, the three kinds and
// who wrote them, who may change a review, and that the request reaches the
// engine untouched. SQL and the engine are stubbed; the filters are proven on
// the live copy against independent SQL and the writes on a throwaway copy (CHANGE log).
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const { queries, buildWhere } = require("../src/modules/reviews/reviews.queries");
const service = require("../src/modules/reviews/reviews.manage");
const helper = require("../src/modules/reviews/reviews.helper");
const { identity } = require("../src/services/identity.service");
const fakeDb = require("./_fake-db");
const { unlock: unlockIdentityAccess, access: identityAccessStore } = require("./_identity-access");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 7, name: "Viewer", access_level: "admin", access_type: "selected" },
];
const ACTIONS = [{ id: 300, module_key: "mod_adminspace", action: "space_list" }];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const ROW = (o) => ({
  id: 9, review_type: 1, user_id: 700, booking_id: 46999, display_anonymous: "1", space_dog_id: 565, space_dog_owner_id: 501, rattings: 4.5, review_text: "Great<br>yard",
  created_dt: "2026-10-06 13:36:06", status: "1", booking_code: "500290", booking_date: "2026-10-05", space_id: 565, space_name: "Big Yard", dog_name: null,
  reviewer_firstname: "Donna", guest_firstname: "Donna", host_firstname: "Sarah", guest_id: 700, host_id: 501, ...o,
});

let db;
let calls;
let lookups;
let listReads;
const saved = {};
beforeEach(() => {
  authHelper.resetLockouts();
  identityAccessStore._reset();
  calls = [];
  lookups = [];
  listReads = [];
  for (const k of ["list", "count", "summary", "one", "targetFigures"]) saved[k] = queries[k];
  queries.targetFigures = async () => ({ avg_rating: 4.5, total_review: 1 });
  for (const k of ["setVisible", "editReview", "deleteReview"]) saved[k] = service[k];
  Object.assign(saved, { lookup: identity.lookup, forList: identity.forList, search: identity.search, check: laravel.checkEmailPassword });
  queries.list = async (filters, paging) => {
    calls.push({ name: "list", filters, paging });
    return [ROW(), ROW({ id: 8, review_type: 2, user_id: 501, space_dog_id: 700, space_dog_owner_id: 700, reviewer_firstname: "Sarah", status: "0", display_anonymous: "0" }), ROW({ id: 7, review_type: 0, user_id: 501, space_dog_id: 33, space_dog_owner_id: 700, dog_name: "Rex", reviewer_firstname: "Sarah" })];
  };
  queries.count = async () => 3;
  queries.summary = async () => [{ type: 1, status: "1", n: 1, total: 4.5 }, { type: 2, status: "0", n: 1, total: 3 }, { type: 0, status: "1", n: 1, total: 5 }];
  queries.one = async (id) => (id === 9 ? ROW() : null);
  for (const k of ["setVisible", "editReview", "deleteReview"])
    service[k] = async (...args) => {
      calls.push({ name: k, args });
      return { status: "1", code: 200, type: "ok", message: "Done.", data: {} };
    };
  identity.lookup = async (ids, options) => {
    lookups.push({ ids, options });
    return { ok: true, byId: new Map(ids.map((i) => [Number(i), { lastname: i === 700 ? "Evans" : "O'Brien", email: "e", mobile: "m" }])) };
  };
  /* A list reads its people through identity.forList after the code (owner, 4 Dec 2026). */
  identity.forList = async (ids) => {
    listReads.push(ids.map(Number));
    return { ok: true, byId: new Map(ids.map((i) => [Number(i), { lastname: Number(i) === 700 ? "Evans" : "O'Brien", email: "e", mobile: "m" }])), pending: new Set() };
  };
  identity.search = async (text) => {
    calls.push({ name: "search", text });
    return { ok: true, ids: [700], more: false };
  };
  db = fakeDb.install({ Roll: ROLES, ModuleAction: ACTIONS, RollAction: [{ roll_id: 7, action_id: 300 }], User: [person(1, 1), person(3, 7)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  for (const k of ["list", "count", "summary", "one", "targetFigures"]) queries[k] = saved[k];
  for (const k of ["setVisible", "editReview", "deleteReview"]) service[k] = saved[k];
  Object.assign(identity, { lookup: saved.lookup, forList: saved.forList, search: saved.search });
  laravel.checkEmailPassword = saved.check;
});

const as = async (id, { code = false } = {}) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  if (code) unlockIdentityAccess(token);
  const auth = (r) => r.set("Authorization", `Bearer ${token}`);
  return {
    get: (url) => auth(request(app).get(url)),
    post: (url, body) => auth(request(app).post(url)).send(body),
    put: (url, body) => auth(request(app).put(url)).send(body),
    patch: (url, body) => auth(request(app).patch(url)).send(body),
  };
};

test("the list: all three kinds, who wrote it about whom by FIRST NAME only, cleaned text, counts per kind", async () => {
  const admin = await as(1);
  const res = await admin.get("/api/reviews");
  assert.equal(res.status, 200);
  const [space, guest, dog] = res.body.data.rows;
  assert.deepEqual([space.kind, space.reviewer.name, space.reviewer.role, space.about.name, space.text, space.anonymous], ["space", "Donna", "Guest", "Big Yard", "Great\nyard", true]);
  assert.deepEqual([guest.kind, guest.reviewer.name, guest.reviewer.role, guest.about.kind, guest.about.name, guest.visible], ["guest", "Sarah", "Host", "guest", "Donna", false]);
  assert.deepEqual([dog.kind, dog.about.name, dog.guest.name], ["dog", "Rex", "Donna"]);
  assert.deepEqual(res.body.data.summary, { all: 3, shown: 2, hidden: 1, kinds: { space: 1, guest: 1, dog: 1 }, rating: 4.8 });
  assert.deepEqual(calls[0].paging.sort, "created", "newest first by default");
  assert.equal(res.body.data.notice, null, "a masked list is the design, not a failure");
  assert.equal(JSON.stringify(res.body).includes("***"), false, "never a masked value");
});

test("owner, 4 Dec 2026: first names and nothing read before the code; real surnames on the list after it, through the list's read", async () => {
  const before = await (await as(1)).get("/api/reviews");
  assert.doesNotMatch(JSON.stringify(before.body), /Evans|O'Brien/);
  assert.equal(before.body.data.identity_revealed, false);
  assert.deepEqual(listReads, [], "nothing is read before the code");
  const after = await (await as(1, { code: true })).get("/api/reviews");
  assert.equal(after.status, 200);
  const [space, guest] = after.body.data.rows;
  assert.deepEqual([space.reviewer.name, guest.reviewer.name, guest.about.name], ["Donna Evans", "Sarah O'Brien", "Donna Evans"]);
  assert.equal(after.body.data.identity_revealed, true);
  assert.equal(after.body.data.identity_pending, 0);
  assert.equal(after.body.data.notice, null);
  assert.equal(listReads.length, 1, "one read for the page's people");
  assert.deepEqual([...listReads[0]].sort((a, b) => a - b), [501, 700]);
  assert.deepEqual(lookups, [], "a list never uses the read of a record page");
});

test("a review's own page: first names and no failure notice before the code; real surnames (an exact read) after it", async () => {
  const masked = await (await as(1)).get("/api/reviews/9");
  assert.equal(masked.status, 200);
  assert.equal(masked.body.data.review.reviewer.name, "Donna");
  assert.equal(masked.body.data.review.host.name, "Sarah");
  assert.equal(masked.body.data.notice, null, "locked is not 'could not be loaded'");
  assert.deepEqual(lookups, [], "the store is not asked before the code");

  const real = await (await as(1, { code: true })).get("/api/reviews/9");
  assert.equal(real.body.data.review.reviewer.name, "Donna Evans");
  assert.equal(real.body.data.review.host.name, "Sarah O'Brien");
  assert.equal(real.body.data.notice, null);
  assert.equal(lookups.length, 1);
  assert.deepEqual([...lookups[0].ids].sort((a, b) => a - b), [501, 700]);
  assert.deepEqual(lookups[0].options, { exact: true });

  identity.lookup = async () => ({ ok: false, reason: "unavailable" });
  const down = await (await as(1, { code: true })).get("/api/reviews/9");
  assert.equal(down.status, 200, "the review still shows");
  assert.equal(down.body.data.review.reviewer.name, "Donna");
  assert.match(down.body.data.notice, /could not be loaded/);
});

test("every filter is validated with a plain message and reaches the query unchanged", async () => {
  const admin = await as(1);
  const ok = await admin.get("/api/reviews?kind=space&kind=dog&status=hidden&rating_min=1&rating_max=2.5&created_from=2026-01-01&created_to=2026-01-31&space_id=565&host_id=501&guest_id=700&booking=500290&anonymous=1&has_text=0&search=Evans&sort=rating&order=asc");
  assert.equal(ok.status, 200);
  const f = calls.find((c) => c.name === "list").filters;
  assert.deepEqual(
    f,
    { kinds: ["space", "dog"], status: "hidden", rating_min: 1, rating_max: 2.5, created_from: "2026-01-01", created_to_exclusive: "2026-02-01", space_id: 565, host_id: 501, guest_id: 700, booking: "500290", anonymous: "1", has_text: "0", search: "Evans", words: [{ text: "Evans", people: [700] }] },
  );
  for (const [qs, message] of [
    ["kind=cat", "Kind must be one of space, guest, dog."],
    ["status=deleted", "Status must be shown or hidden."],
    ["rating_min=0", "Lowest stars must be from 1 to 5."],
    ["rating_max=6", "Highest stars must be from 1 to 5."],
    ["rating_min=4&rating_max=2", "The lowest stars must not be above the highest stars."],
    ["created_from=2026-02-30", null],
    ["created_from=2026-03-01&created_to=2026-02-01", "“Written from” must be on or before “Written to”."],
    ["space_id=abc", "That space id is not valid."],
    ["booking=50%25", "A booking is its id or its booking number."],
    ["anonymous=2", "Anonymous must be 0 or 1."],
    ["sort=text", null],
  ]) {
    const res = await admin.get(`/api/reviews?${qs}`);
    assert.equal(res.status, 400, qs);
    if (message) assert.equal(res.body.message, message, qs);
  }
});

test("the filters become exactly this SQL (bound values, never text in the query)", () => {
  const w = buildWhere({ kinds: ["guest"], status: "shown", space_id: 565, booking: "500290", search: "50%_x" });
  assert.match(w.sql, /r\.review_type IN \(:types\)/);
  assert.deepEqual(w.params.types, [2]);
  assert.match(w.sql, /r\.status = '1'/);
  assert.match(w.sql, /\(\(r\.review_type = 1 AND r\.space_dog_id = :spaceId\) OR \(r\.review_type IN \(0, 2\) AND b\.space_id = :spaceId\)\)/, "a space's reviews both ways");
  assert.equal(w.params.bookingRow, 500290);
  assert.equal(w.params.like0, "%50\\%\\_x%", "% and _ are searched for, not wildcards (one word, matched anywhere)");
  assert.equal(w.sql.includes("500290"), false);
  assert.equal(buildWhere({ booking: "SS-12" }).params.bookingRow, -1, "a code never matches a row id by accident");
});

test("reviews.view to read and reviews.edit to change - a narrow 'selected' role (myAdmin had no review rights) holds neither", async () => {
  const viewer = await as(3);
  assert.equal((await viewer.get("/api/reviews")).status, 403);
  assert.equal((await viewer.get("/api/reviews/9")).status, 403);
  assert.equal((await viewer.patch("/api/reviews/9/visibility", { visible: false })).status, 403);
  assert.equal((await viewer.put("/api/reviews/9", { rating: 4, text: "", anonymous: false })).status, 403);
  assert.equal((await viewer.post("/api/reviews/9/delete", { confirm: "DELETE" })).status, 403);
  const admin = await as(1);
  assert.equal((await admin.get("/api/reviews/9")).status, 200);
  assert.equal((await admin.get("/api/reviews/99")).status, 404);
  assert.equal((await admin.patch("/api/reviews/9/visibility", { visible: false, reason: "Spam" })).status, 200);
  assert.equal((await admin.put("/api/reviews/9", { rating: 4, text: "Fine", anonymous: false })).status, 200);
  assert.equal((await admin.post("/api/reviews/9/delete", { confirm: "DELETE" })).status, 200);
  assert.deepEqual(calls.filter((c) => c.name !== "list").map((c) => [c.name, c.args[0], c.args[1]]), [
    ["setVisible", 9, { visible: false, reason: "Spam" }],
    ["editReview", 9, { rating: 4, text: "Fine", anonymous: false }],
    ["deleteReview", 9, { confirm: "DELETE" }],
  ]);
  assert.equal((await admin.put("/api/reviews/9", { rating: 4.25, text: "", anonymous: false })).body.message, "The rating goes in whole or half stars.");
  assert.equal((await admin.get("/api/reviews/0")).body.message, "That review id is not valid.");
});

test("the record shows the review with the figure it counts towards; a guest review has none", async () => {
  assert.equal((await helper.getOne(99)).code, 404);
  const one = await helper.getOne(9);
  assert.deepEqual(one.data.target, { avg_rating: 4.5, total_review: 1 });
  assert.equal(one.data.review.booking.code, "500290");
  queries.one = async () => ROW({ review_type: 2, space_dog_id: 700 });
  assert.equal((await helper.getOne(9)).data.target, null);
});
