// Owner, 4 Dec 2026: "Real details are shown - outside too, real data in place of ***, in the filters too, everywhere
// until it expires". Every list, picker and log route tells its helper whether this session has entered its access
// code; exports are still told "masked" (a downloaded file cannot expire with the window). The helpers are stubbed and
// only record what the route told them, so nothing is read, streamed or written; NODE_ENV=test (tests/_setup.js)
// blocks the network and every send.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const fakeDb = require("./_fake-db");
const { unlock: unlockIdentityAccess, access: identityAccessStore } = require("./_identity-access");

const giftCards = require("../src/modules/gift-cards/gift-cards.helper");
const coupons = require("../src/modules/coupons/coupons.helper");
const alerts = require("../src/modules/space-alerts/space-alerts.helper");
const chat = require("../src/modules/chat/chat.helper");
const spaces = require("../src/modules/spaces/spaces.helper");
const spaceHistory = require("../src/modules/spaces/spaces.history");
const spaceBookings = require("../src/modules/spaces/calendar/calendar.bookings");
const spaceLogs = require("../src/modules/spaces/spaces.logs");
const customers = require("../src/modules/customers/customers.helper");
const dogs = require("../src/modules/dogs/dogs.helper");
const dogExport = require("../src/modules/dogs/dogs.export");

const ROLES = [{ id: 1, name: "Administrator", access_level: "all", access_type: "all" }];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const LIST = { rows: [], total: 0, page: 1, perPage: 25 };
const OK_LIST = { status: "1", code: 200, type: "test_list", message: "Test", data: { rows: [], total: 0 } };
/* An export or an action that stops here: the route answers it as an error, so nothing is streamed or written. */
const STOP = { status: "0", code: 422, type: "test_stop", message: "Stopped by the test.", data: null };

/** [module, function name, what the stub answers, which argument says whether real details may be shown]. */
const STUBS = [
  [giftCards, "list", LIST, 2],
  [coupons, "list", LIST, 2],
  [coupons, "options", LIST, 2],
  [alerts, "list", LIST, 2],
  [chat, "list", LIST, 2],
  [chat, "participantOptions", LIST, 2],
  [spaces, "list", LIST, 2],
  [spaces, "prepareExport", STOP, 1],
  [spaceHistory, "list", OK_LIST, 2],
  [spaceBookings, "list", OK_LIST, 2],
  [spaceLogs, "list", OK_LIST, 1],
  [customers, "list", LIST, 2],
  [customers, "prepareExport", STOP, 1],
  [customers, "deletionPreview", OK_LIST, 1],
  [customers, "deleteCustomer", STOP, 3],
  [dogs, "list", { ...LIST, identity_revealed: false, identity_pending: 0 }, 2],
  [dogExport, "prepare", STOP, 1],
];

let db;
let told;
let realFns;
let realCheck;
beforeEach(() => {
  authHelper.resetLockouts();
  identityAccessStore._reset();
  told = [];
  realFns = STUBS.map(([mod, name]) => mod[name]);
  for (const [mod, name, answer, at] of STUBS) {
    mod[name] = async (...args) => {
      told.push({ fn: name, revealed: args[at] });
      return answer;
    };
  }
  db = fakeDb.install({ Roll: ROLES, ModuleAction: [], RollAction: [], User: [person(1, 1)] });
  realCheck = laravel.checkEmailPassword;
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  STUBS.forEach(([mod, name], i) => {
    mod[name] = realFns[i];
  });
  laravel.checkEmailPassword = realCheck;
});

/**
 * A signed-in admin with full rights, with or without the access code.
 *
 * @param {{code?: boolean}} [opts] - code: this session has entered its access code.
 * @returns {Promise<{get: Function, post: Function}>} Request helpers carrying the session.
 */
const as = async ({ code = false } = {}) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: "u1@t.example", password: "pw" })).body.data.token;
  if (code) unlockIdentityAccess(token);
  const auth = (r) => r.set("Authorization", `Bearer ${token}`);
  return { get: (url) => auth(request(app).get(url)), post: (url, body) => auth(request(app).post(url)).send(body) };
};

/** Every list, picker and log route of the admin that shows people, with the function its route calls. */
const SHOWN = [
  ["/api/gift-cards", "list"],
  ["/api/coupons", "list"],
  ["/api/coupons/options/customers", "options"],
  ["/api/space-alerts", "list"],
  ["/api/space-alerts/options/customers", "options"],
  ["/api/chat", "list"],
  ["/api/chat/options/guests", "participantOptions"],
  ["/api/chat/options/hosts", "participantOptions"],
  ["/api/spaces", "list"],
  ["/api/spaces/new/owners", "options"],
  ["/api/spaces/logs", "list"],
  ["/api/spaces/565/history", "list"],
  ["/api/spaces/565/history?source=old_site", "list"],
  ["/api/spaces/565/calendar/bookings", "list"],
  ["/api/options/customers", "options"],
  ["/api/options/hosts", "options"],
  ["/api/customers", "list"],
  ["/api/customers/501/deletion", "deletionPreview"],
  ["/api/dogs", "list"],
];

test("every list, picker and log route shows masked copies before the access code and real details after it (owner, 4 Dec 2026)", async () => {
  const masked = await as();
  for (const [url, fn] of SHOWN) {
    told = [];
    const res = await masked.get(url);
    assert.equal(res.status, 200, `${url} answers`);
    assert.equal(told.length, 1, `${url} reached its helper once`);
    assert.equal(told[0].fn, fn, url);
    assert.equal(told[0].revealed, false, `${url} without the code`);
  }
  const shown = await as({ code: true });
  for (const [url, fn] of SHOWN) {
    told = [];
    const res = await shown.get(url);
    assert.equal(res.status, 200, `${url} answers`);
    assert.equal(told[0].fn, fn, url);
    assert.equal(told[0].revealed, true, `${url} after the code`);
  }
});

test("the delete refusal names the people on the blocking bookings the same way: masked before the code, real after", async () => {
  /* The delete itself is stubbed to stop at once: nothing is deleted, scheduled or logged. */
  told = [];
  await (await as()).post("/api/customers/501/delete", { mode: "grace", confirm: "DELETE" });
  assert.deepEqual(told.map((t) => [t.fn, t.revealed]), [["deleteCustomer", false]]);
  told = [];
  await (await as({ code: true })).post("/api/customers/501/delete", { mode: "grace", confirm: "DELETE" });
  assert.deepEqual(told.map((t) => [t.fn, t.revealed]), [["deleteCustomer", true]]);
});

test("exports stay masked even after the access code: a downloaded file cannot expire with the window", async () => {
  const shown = await as({ code: true });
  for (const [url, fn] of [["/api/customers/export.csv", "prepareExport"], ["/api/spaces/export.csv", "prepareExport"], ["/api/dogs/export.csv", "prepare"]]) {
    told = [];
    const res = await shown.get(url);
    assert.equal(res.status, 422, `${url} stopped by the test, nothing streamed`);
    assert.deepEqual(told.map((t) => [t.fn, t.revealed]), [[fn, false]], url);
  }
});

test("the spaces picker is never told to reveal anything: it shows no people", async () => {
  told = [];
  await (await as({ code: true })).get("/api/options/spaces?search=Big");
  await (await as({ code: true })).get("/api/coupons/options/spaces?search=Big");
  assert.deepEqual(told.map((t) => [t.fn, t.revealed]), [["options", undefined], ["options", undefined]]);
});
