// Customer sessions + bank details QC. SQL and the Laravel store are stubbed;
// the session SQL (incl. the isonline / islogout rule) is proven on a throwaway
// copy (CHANGE log 2026-10-24). Nothing here can send anything.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const { queries } = require("../src/modules/customers/customers.queries");
const { identity } = require("../src/services/identity.service");
const { deviceLabel } = require("../src/modules/customers/customers.account");
const fakeDb = require("./_fake-db");
const { unlock: unlockIdentityAccess } = require("./_identity-access");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 7, name: "Operator", access_level: "admin", access_type: "selected" },
];
const ACTIONS = [
  { id: 120, module_key: "mod_user", action: "customer_list" },
  { id: 256, module_key: "mod_user", action: "customer_view" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });

let db;
let calls;
let bankStore;
let sessionRows;
const saved = {};
const STUBS = ["one", "sessions", "signOut", "bankAccounts", "walletBalanceCents"];

beforeEach(() => {
  authHelper.resetLockouts();
  calls = [];
  const future = new Date(Date.now() + 3600e3);
  const past = new Date(Date.now() - 3600e3);
  sessionRows = [
    { id: 11, device_uid: "web-abcdef123456", expires_at: future, device_name: "Chrome", platform: "Windows", nickname: null, last_active_at: new Date("2026-10-24T01:00:00Z"), first_seen: new Date("2026-07-01T00:00:00Z") },
    { id: 12, device_uid: "ios-999999", expires_at: past, device_name: null, model_name: "iPhone 15", platform: "iOS", nickname: "Work phone", last_active_at: null, first_seen: null },
  ];
  bankStore = { ok: true, byBankId: new Map([[31, { account_holder_name: "Sarah O'Brien", bank_name: "CBA", bsb_code: "062000", account_number: "12345678" }]]) };
  for (const k of STUBS) saved[k] = queries[k];
  Object.assign(saved, { bank: identity.bankDetails, check: laravel.checkEmailPassword });
  queries.one = async (id) =>
    id === 501
      ? { id: 501, firstname: "Sarah", access_level: "front", is_deleted: "0", account_type: "both" }
      : id === 502
        ? { id: 502, firstname: "Dee", access_level: "front", is_deleted: "0", account_type: "dog" }
        : id === 503
          ? { id: 503, firstname: "Hal", access_level: "front", is_deleted: "0", account_type: "space" }
          : id === 1
            ? { id: 1, access_level: "all" }
            : null;
  queries.sessions = async () => sessionRows;
  queries.signOut = async (id, sessionId) => {
    calls.push({ name: "signOut", id, sessionId });
    return sessionId ? (sessionId === 11 ? 1 : 0) : 2;
  };
  queries.bankAccounts = async () => [
    { id: 31, method_code: "bank", is_default: "1", created_date: new Date("2026-03-01T00:00:00Z") },
    { id: 32, method_code: "bank", is_default: "0", created_date: null },
  ];
  queries.walletBalanceCents = async () => 4550;
  identity.bankDetails = async (id) => {
    calls.push({ name: "bankStore", id });
    return bankStore;
  };
  db = fakeDb.install({ Roll: ROLES, ModuleAction: ACTIONS, RollAction: [{ roll_id: 7, action_id: 120 }, { roll_id: 7, action_id: 256 }], User: [person(1, 1), person(3, 7)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  for (const k of STUBS) queries[k] = saved[k];
  identity.bankDetails = saved.bank;
  laravel.checkEmailPassword = saved.check;
});

/* CHANGE-2820 - bank details need an access code; `as()` has entered one. */
const as = async (id, { withAccessCode = true } = {}) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  if (withAccessCode) unlockIdentityAccess(token);
  return {
    get: (url) => request(app).get(url).set("Authorization", `Bearer ${token}`),
    post: (url, body) => request(app).post(url).set("Authorization", `Bearer ${token}`).send(body),
  };
};
const logs = (type) => db.tables.ActivityLog.filter((r) => r.log_type === type);

test("sessions: each device with a readable name, active = not expired, times in Sydney", async () => {
  const res = await (await as(1)).get("/api/customers/501/sessions");
  assert.equal(res.status, 200);
  const [a, b] = res.body.data.rows;
  assert.equal(a.device, "Chrome (Windows)");
  assert.equal(a.device_ref, "…123456", "only the end of the device id");
  assert.equal(a.active, true);
  assert.equal(a.last_active_at, "2026-10-24T12:00:00.000Z", "01:00 UTC = 12:00 noon AEDT");
  assert.equal(b.device, "Work phone", "the person's own nickname wins");
  assert.equal(b.active, false);
  assert.equal(res.body.data.active, 1);
});

test("sign out one device / every device: the right rows, a log row each, plain messages", async () => {
  const admin = await as(1);
  let res = await admin.post("/api/customers/501/sessions/sign-out", { session_id: 11 });
  assert.equal(res.status, 200);
  assert.equal(res.body.message, "Signed out of that device.");
  assert.deepEqual(calls.at(-1), { name: "signOut", id: 501, sessionId: 11 });
  res = await admin.post("/api/customers/501/sessions/sign-out", {});
  assert.equal(res.body.message, "Signed out of 2 devices.");
  assert.deepEqual(calls.at(-1), { name: "signOut", id: 501, sessionId: null });
  assert.equal(logs("Customer signed out").length, 2);
  assert.match(logs("Customer signed out")[1].description, /every device \(2 sessions\)/);
});

test("sign out: a session already gone is a plain 404; bad ids are refused; unknown or admin account is 404", async () => {
  const admin = await as(1);
  let res = await admin.post("/api/customers/501/sessions/sign-out", { session_id: 99 });
  assert.equal(res.status, 404);
  assert.equal(res.body.message, "That session has already ended.");
  for (const bad of ["abc", -1, 0, 1.5]) assert.equal((await admin.post("/api/customers/501/sessions/sign-out", { session_id: bad })).status, 400, String(bad));
  assert.equal((await admin.post("/api/customers/501/sessions/sign-out", { user_id: 5 })).status, 400, "no other fields");
  assert.equal((await admin.post("/api/customers/1/sessions/sign-out", {})).status, 404);
  assert.equal((await admin.get("/api/customers/999/sessions")).status, 404);
  assert.equal(logs("Customer signed out").length, 0);
});

test("bank: the REAL details from the Laravel store, the default first, wallet balance, and the look is logged", async () => {
  const res = await (await as(1)).get("/api/customers/501/bank");
  assert.equal(res.status, 200);
  const [a, b] = res.body.data.rows;
  assert.deepEqual(
    { ...a, added: undefined },
    { id: 31, is_default: true, method: "Bank account", identity: "ok", account_holder_name: "Sarah O'Brien", bank_name: "CBA", bsb_code: "062000", account_number: "12345678", added: undefined },
  );
  assert.equal(a.added, "2026-03-01T11:00:00.000Z", "TIMESTAMP is UTC -> Sydney");
  assert.equal(b.identity, "missing", "no Laravel row for this account");
  assert.equal(b.account_number, null);
  assert.equal(res.body.data.wallet_cents, 4550);
  assert.doesNotMatch(JSON.stringify(res.body), /\*\*\*/);
  const [logRow] = logs("Customer bank details viewed");
  assert.match(logRow.description, /Bank details of customer 501 \(Sarah\) viewed \(2 accounts\)/);
  assert.doesNotMatch(logRow.save_new_data || "", /12345678|062000/, "numbers never in the log");
});

test("bank: store not set up / not answering -> no values, a notice, nothing logged; no accounts -> the store is not asked", async () => {
  const admin = await as(1);
  bankStore = { ok: false, reason: "not_configured" };
  let res = await admin.get("/api/customers/501/bank");
  assert.equal(res.status, 200);
  assert.match(res.body.data.notice, /not set up on this server \(LARAVEL_BASE_URL\)/);
  assert.equal(res.body.data.rows[0].account_number, null);
  assert.equal(res.body.data.rows[0].identity, "unavailable");
  bankStore = { ok: false, reason: "unreachable" };
  res = await admin.get("/api/customers/501/bank");
  assert.match(res.body.data.notice, /could not be loaded/);
  assert.equal(logs("Customer bank details viewed").length, 0);
  queries.bankAccounts = async () => [];
  calls = [];
  res = await admin.get("/api/customers/501/bank");
  assert.deepEqual(res.body.data.rows, []);
  assert.equal(calls.some((c) => c.name === "bankStore"), false);
});

test("bank is for hosts: Host and Both see it, a dog owner only gets a plain 409 and the store is not asked", async () => {
  const admin = await as(1);
  assert.equal((await admin.get("/api/customers/503/bank")).status, 200, "Host");
  assert.equal((await admin.get("/api/customers/501/bank")).status, 200, "Both");
  calls = [];
  const res = await admin.get("/api/customers/502/bank");
  assert.equal(res.status, 409);
  assert.equal(res.body.message, "Bank details are for hosts. This customer uses SniffSpace as a dog owner only.");
  assert.equal(calls.some((c) => c.name === "bankStore"), false);
});

test("permissions: sessions and bank need their own keys (a view-only role gets 403)", async () => {
  const operator = await as(3);
  assert.equal((await operator.get("/api/customers/501/sessions")).status, 403);
  assert.equal((await operator.post("/api/customers/501/sessions/sign-out", {})).status, 403);
  assert.equal((await operator.get("/api/customers/501/bank")).status, 403);
  assert.equal(calls.length, 0);
  assert.equal((await request(app).get("/api/customers/501/bank")).status, 401);
});

test("deviceLabel: a website session is named by its browser and system when the app recorded them", () => {
  /* Owner, 22 Dec 2026: two sessions both called "Web Browser" could not be told apart. */
  const web = { device_name: "Web Browser", platform: "web" };
  assert.equal(deviceLabel({ ...web, device_meta: { browser_name: "Chrome", browser_version: "142.0.7444.60", browser_platform: "Win32" } }), "Chrome 142 on Windows");
  assert.equal(deviceLabel({ ...web, device_meta: JSON.stringify({ browser_name: "Safari", browser_platform: "MacIntel" }) }), "Safari on macOS", "stored as text");
  assert.equal(deviceLabel({ ...web, device_meta: { browser_name: "Chrome", browser_user_agent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/142.0" } }), "Chrome on Android", "the system from the user agent");
  assert.equal(deviceLabel({ ...web, device_meta: { browser_name: "Firefox" } }), "Firefox", "no system recorded");
  assert.equal(deviceLabel({ nickname: "Home iPad", device_meta: { browser_name: "Chrome" } }), "Home iPad", "the person's own name still wins");
  assert.equal(deviceLabel({ ...web, device_meta: "not json" }), "Web Browser", "unreadable details fall back to the stored name");
  assert.equal(deviceLabel({ ...web, device_meta: { browser_name: "<b>x</b>".repeat(40) } }).length <= 60, true, "a long stored name is cut");
});

test("sessions: each row says whether it is the website or the app", async () => {
  const future = new Date(Date.now() + 3600e3);
  sessionRows = [
    { id: 21, device_uid: "a1", expires_at: future, device_name: "Web Browser", platform: "web", device_meta: { browser_name: "Chrome", browser_version: "142", browser_platform: "Win32" } },
    { id: 22, device_uid: "a2", expires_at: future, model_name: "iPhone 15", platform: "ios", device_type: "phone" },
    { id: 23, device_uid: "a3", expires_at: future, device_name: "Web Browser", platform: "web", device_meta: null },
  ];
  const { rows } = (await (await as(1)).get("/api/customers/501/sessions")).body.data;
  assert.deepEqual(rows.map((r) => [r.device, r.kind]), [["Chrome 142 on Windows", "web"], ["iPhone 15 (ios)", "app"], ["Web Browser", "web"]]);
  assert.equal(Object.hasOwn(rows[0], "device_meta"), false, "the stored details (they hold an IP address) never leave the server");
});

test("deviceLabel: nickname, then name + platform without repeating, then whatever is known", () => {
  assert.equal(deviceLabel({ nickname: "Home iPad" }), "Home iPad");
  assert.equal(deviceLabel({ device_name: "Chrome on Windows", platform: "Windows" }), "Chrome on Windows");
  assert.equal(deviceLabel({ model_name: "Pixel 8", platform: "Android" }), "Pixel 8 (Android)");
  assert.equal(deviceLabel({}), "Unknown device");
});
