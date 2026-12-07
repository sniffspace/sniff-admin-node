// The searchable pickers behind the list filters (owner, 26 Nov 2026: "guest id host id or space id
// text field ki jagah select2 ... api se load"). /api/options/customers and /api/options/spaces reuse
// the coupon pickers' own search (first name, ID, or a whole email / mobile / surname through the
// sign-in service; spaces by name, suburb, postcode or number) and are open to any role that can
// read a list. A picker is a list, so it stays masked even after the access code.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const couponsHelper = require("../src/modules/coupons/coupons.helper");
const fakeDb = require("./_fake-db");
const { unlock, access } = require("./_identity-access");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 7, name: "Booking viewer", access_level: "admin", access_type: "selected" },
  { id: 8, name: "No lists", access_level: "admin", access_type: "selected" },
];
const ACTIONS = [{ id: 300, module_key: "mod_adminbooking", action: "booking_list" }];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });

let db;
let calls;
const saved = {};
beforeEach(() => {
  authHelper.resetLockouts();
  access._reset();
  calls = [];
  saved.options = couponsHelper.options;
  couponsHelper.options = async (kind, q, revealed) => {
    calls.push({ kind, q, revealed });
    return { rows: [{ id: 501, label: kind === "customers" ? "Sarah S****" : "Big Yard", detail: "x" }], total: 1, page: q.page || 1, perPage: 25, notice: null };
  };
  db = fakeDb.install({ Roll: ROLES, ModuleAction: ACTIONS, RollAction: [{ roll_id: 7, action_id: 300 }], User: [person(1, 1), person(3, 7), person(4, 8)] });
  saved.check = laravel.checkEmailPassword;
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  access._reset();
  couponsHelper.options = saved.options;
  laravel.checkEmailPassword = saved.check;
});

const as = async (id, { code = false } = {}) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  if (code) unlock(token);
  return { get: (url) => request(app).get(url).set("Authorization", `Bearer ${token}`) };
};

test("signed out 401; a role that can read no list 403; a role that can read one list (bookings) may search", async () => {
  assert.equal((await request(app).get("/api/options/customers?search=Sar")).status, 401);
  const none = await as(4);
  assert.equal((await none.get("/api/options/customers?search=Sar")).status, 403);
  assert.equal((await none.get("/api/options/spaces?search=Big")).status, 403);
  const bookings = await as(3);
  assert.equal((await bookings.get("/api/options/customers?search=Sar")).status, 200);
  assert.equal((await bookings.get("/api/options/spaces?search=Big")).status, 200);
});

test("customers, hosts and spaces use the coupon pickers' own search; the people pickers show real details after the access code (owner, 4 Dec 2026)", async () => {
  const masked = await as(1);
  assert.equal((await masked.get("/api/options/customers?search=Sar")).status, 200);
  const admin = await as(1, { code: true });
  const people = await admin.get("/api/options/customers?search=Sar&page=2");
  assert.equal(people.status, 200);
  assert.equal(people.body.type, "customer_options");
  assert.equal(people.body.data.rows[0].label, "Sarah S****");
  assert.equal((await admin.get("/api/options/hosts?search=Sar")).body.type, "host_options");
  const spaces = await admin.get("/api/options/spaces?ids=565,566");
  assert.equal(spaces.body.type, "space_options");
  /* Owner, 4 Dec 2026 (replacing the 26 Nov rule): a picker of people is asked for real details once the code is in.
     The spaces picker shows no people, so it is never told. */
  assert.deepEqual(calls, [
    { kind: "customers", q: { search: "Sar", page: 1 }, revealed: false },
    { kind: "customers", q: { search: "Sar", page: 2 }, revealed: true },
    { kind: "hosts", q: { search: "Sar", page: 1 }, revealed: true },
    { kind: "spaces", q: { ids: "565,566", page: 1 }, revealed: undefined },
  ]);
});

test("the search is checked: 100 characters at most, nothing else accepted", async () => {
  const admin = await as(1);
  assert.equal((await admin.get(`/api/options/customers?search=${"a".repeat(100)}`)).status, 200);
  const long = await admin.get(`/api/options/customers?search=${"a".repeat(101)}`);
  assert.equal(long.status, 400);
  assert.equal((await admin.get("/api/options/spaces?evil=1")).status, 400);
  assert.equal(calls.length, 1, "only the valid request reached the search");
});
