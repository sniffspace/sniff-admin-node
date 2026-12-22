// CHANGE-2820 - the whole gate through the real HTTP doors: until an admin
// enters an access code, NO screen and no export may carry a real email, mobile,
// surname or bank detail, and the sign-in store must not even be asked. After
// the code, everything reads as it did before.
//
// The database, the Laravel store and every send are stubbed; the suite runs
// with NODE_ENV=test, so nothing can be written or sent.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const fakeLaravelAccess = require("./_fake-laravel-access");
const authHelper = require("../src/modules/auth/auth.helper");
const { queries } = require("../src/modules/customers/customers.queries");
const { identity } = require("../src/services/identity.service");
const access = require("../src/services/identity-access.service");
const fakeDb = require("./_fake-db");

const ROLES = [{ id: 1, name: "Administrator", access_level: "all", access_type: "all" }];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });

/* What the main dtm_user row holds: live's own masked copies. */
const MASKED = Object.freeze({ masked_lastname: "R****", masked_email: "sa***********@g****.com", masked_mobile: "04******75" });
/* What the sign-in store holds. */
const REAL = Object.freeze({ lastname: "Robinson", email: "sarah.robinson@gmail.com", mobile: "0412345675", gender: "female", unreadable: false });

const customerRow = (id = 501) => ({
  id,
  firstname: "Sarah",
  ...MASKED,
  access_level: "front",
  account_type: "both",
  user_type: "2",
  sso: "0",
  active: "1",
  is_deleted: "0",
  mobileverification: "1",
  emailverification: "1",
  idverification: "1",
  isgreenidverified: "1",
  is_2fa_enable: "0",
  profile_completed: 1,
  newsletter_subscribe: 0,
  created_date: "2026-01-01 00:00:00",
  last_login_time: null,
  suburb: "Bondi",
  postcode: "2026",
  gender: "female",
  business_name: "",
  abn: "",
});

let db;
let lookupCalls;
let bankCalls;
let bankArgs;
let sentCodes;
let fakeAccess;
const saved = {};
const STUBS = ["list", "one", "counts", "count", "bankAccounts", "walletBalanceCents", "guestWalletCents", "exportChunk"];

beforeEach(() => {
  authHelper.resetLockouts();
  access._reset();
  lookupCalls = 0;
  bankCalls = 0;
  bankArgs = [];
  fakeAccess = fakeLaravelAccess.install();
  sentCodes = fakeAccess.codes; // what Laravel would have emailed the admin
  for (const k of STUBS) saved[k] = queries[k];
  Object.assign(saved, { lookup: identity.lookup, forList: identity.forList, bank: identity.bankDetails, available: identity.available, check: laravel.checkEmailPassword });

  queries.list = async () => ({ rows: [customerRow()], total: 1 });
  queries.one = async (id) => (id === 501 ? customerRow() : id === 1 ? { id: 1, access_level: "all" } : null);
  queries.counts = async () => ({});
  queries.guestWalletCents = async () => 0;
  queries.count = async () => 1;
  queries.exportChunk = async (filters, { afterId }) => (afterId ? [] : [customerRow()]);
  queries.bankAccounts = async () => [{ id: 31, method_code: "bank", is_default: "1", created_date: null, display_data: JSON.stringify({ account_number: "******5678" }) }];
  queries.walletBalanceCents = async () => 0;

  identity.available = () => true;
  identity.lookup = async (ids) => {
    /* The admin's own address for the code is a different call: only customer reads are counted. */
    if (!ids.includes(501)) return { ok: true, byId: new Map(ids.map((id) => [Number(id), { email: "admin@example.test", lastname: "Admin", unreadable: false }])) };
    lookupCalls += 1;
    return { ok: true, byId: new Map([[501, { ...REAL }]]) };
  };
  /* A list's read after the code (identity.forList, owner 4 Dec 2026): customer 501 already read. */
  identity.forList = async (ids) => ({ ok: true, byId: new Map(ids.includes(501) ? [[501, { ...REAL }]] : []), pending: new Set() });
  identity.bankDetails = async (userId, bankIds) => {
    bankCalls += 1;
    bankArgs.push([userId, bankIds]);
    return { ok: true, byBankId: new Map([[31, { account_holder_name: "Sarah Robinson", bank_name: "CBA", bsb_code: "062000", account_number: "12345678" }]]) };
  };

  db = fakeDb.install({ Roll: ROLES, ModuleAction: [], RollAction: [], User: [person(1, 1)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});

afterEach(() => {
  db.restore();
  access._reset();
  for (const k of STUBS) queries[k] = saved[k];
  identity.lookup = saved.lookup;
  identity.forList = saved.forList;
  identity.bankDetails = saved.bank;
  identity.available = saved.available;
  laravel.checkEmailPassword = saved.check;
  fakeAccess.restore();
});

const as = async (id = 1) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  const call = (method) => (url, body) => request(app)[method](url).set("Authorization", `Bearer ${token}`).send(body);
  return { get: call("get"), post: call("post"), token };
};

/** Signs in and walks the whole code flow, as the screen does. */
const unlocked = async () => {
  const admin = await as(1);
  const started = await admin.post("/api/identity-access/start");
  assert.equal(started.body.data.status, "code_required");
  const verified = await admin.post("/api/identity-access/verify", { challenge_id: started.body.data.challenge_id, code: sentCodes.at(-1).code });
  assert.equal(verified.status, 200, verified.body.message);
  return admin;
};

/* ---------------- hidden by default ---------------- */

test("the customer list is masked until a code is entered, and the sign-in store is never asked", async () => {
  const res = await (await as(1)).get("/api/customers");
  assert.equal(res.status, 200);
  const row = res.body.data.rows[0];
  assert.equal(row.email, MASKED.masked_email);
  assert.equal(row.mobile, MASKED.masked_mobile);
  assert.equal(row.lastname, MASKED.masked_lastname);
  assert.equal(row.identity, "masked");
  assert.equal(res.body.data.identity_revealed, false);
  assert.equal(lookupCalls, 0, "nothing real is even read");
  assert.doesNotMatch(JSON.stringify(res.body), /sarah\.robinson|0412345675|Robinson/);
});

test("one customer's page is masked too", async () => {
  const res = await (await as(1)).get("/api/customers/501");
  assert.equal(res.status, 200);
  const c = res.body.data.customer;
  assert.equal(c.email, MASKED.masked_email);
  assert.equal(c.identity, "masked");
  assert.equal(c.gender, null, "gender comes from the store as well");
  assert.equal(res.body.data.identity_revealed, false);
  assert.equal(lookupCalls, 0);
  assert.doesNotMatch(JSON.stringify(res.body), /sarah\.robinson|0412345675|Robinson/);
});

test("bank details are masked to the stored last digits, and the store is not asked", async () => {
  const res = await (await as(1)).get("/api/customers/501/bank");
  assert.equal(res.status, 200);
  const row = res.body.data.rows[0];
  assert.equal(row.identity, "masked");
  assert.equal(row.account_number, "******5678");
  assert.equal(row.bsb_code, null);
  assert.equal(row.account_holder_name, null);
  assert.equal(bankCalls, 0);
  assert.doesNotMatch(JSON.stringify(res.body), /062000|12345678|Sarah Robinson/);
});

test("the host payout bank details are refused outright, as the old admin's own code did", async () => {
  const res = await (await as(1)).get("/api/payouts/501/bank");
  assert.equal(res.status, 403);
  assert.equal(res.body.type, "identity_locked");
  assert.match(res.body.message, /access code/i);
  assert.equal(bankCalls, 0);
});

test("the export carries the masked values, never real ones", async () => {
  const res = await (await as(1)).get("/api/customers/export.csv");
  assert.equal(res.status, 200);
  assert.match(res.text, /sa\*{11}@g\*{4}\.com/);
  assert.doesNotMatch(res.text, /sarah\.robinson|0412345675|Robinson/);
  assert.equal(lookupCalls, 0);
});

/* ---------------- after the code ---------------- */

test("after the right code a customer's own page, bank AND the list show the real values; the export stays masked (owner, 4 Dec 2026)", async () => {
  const admin = await unlocked();

  /* Owner, 4 Dec 2026: the list shows real details too until the window ends (replacing the 26 Nov rule). */
  const list = await admin.get("/api/customers");
  assert.equal(list.body.data.rows[0].email, REAL.email);
  assert.equal(list.body.data.rows[0].identity, "ok");
  assert.equal(list.body.data.identity_revealed, true);
  assert.equal(list.body.data.identity_pending, 0);

  const one = await admin.get("/api/customers/501");
  assert.equal(one.body.data.customer.email, REAL.email);
  assert.equal(one.body.data.customer.gender, "female");

  const bank = await admin.get("/api/customers/501/bank");
  assert.equal(bank.body.data.rows[0].account_number, "12345678");
  assert.deepEqual(bankArgs.at(-1), [501, [31]], "read by the customer's own account ids (Laravel's bankid)");
  assert.equal(bank.body.data.rows[0].bsb_code, "062000");

  const csv = await admin.get("/api/customers/export.csv");
  assert.doesNotMatch(csv.text, /sarah\.robinson@gmail\.com|0412345675|Robinson/, "an export stays masked even after the code");
});

test("one code covers every customer, not just the one that was open", async () => {
  const admin = await unlocked();
  queries.one = async (id) => (id === 777 ? { ...customerRow(777) } : id === 1 ? { id: 1, access_level: "all" } : null);
  identity.lookup = async (ids) => (ids.includes(777) ? { ok: true, byId: new Map([[777, { ...REAL, email: "other@example.test" }]]) } : { ok: true, byId: new Map() });
  const res = await admin.get("/api/customers/777");
  assert.equal(res.body.data.customer.email, "other@example.test", "no second code for the next customer");
});

test("closing hides everything again at once", async () => {
  const admin = await unlocked();
  await admin.post("/api/identity-access/close");
  const res = await admin.get("/api/customers");
  assert.equal(res.body.data.rows[0].email, MASKED.masked_email);
  assert.equal(res.body.data.identity_revealed, false);
});

test("signing out ends it: the next session starts masked", async () => {
  const admin = await unlocked();
  await admin.post("/api/auth/sign-out");
  const next = await as(1);
  const state = await next.get("/api/identity-access");
  assert.equal(state.body.data.revealed, false);
  const res = await next.get("/api/customers");
  assert.equal(res.body.data.rows[0].email, MASKED.masked_email);
});

test("a second session of the same admin is hidden until it enters its own code", async () => {
  await unlocked();
  const other = await as(1);
  const res = await other.get("/api/customers");
  assert.equal(res.body.data.rows[0].email, MASKED.masked_email, "the window belongs to the session that was verified");
});

test("the gate needs a signed-in admin", async () => {
  for (const url of ["/api/identity-access", "/api/identity-access/start"]) {
    const res = await request(app)[url.endsWith("start") ? "post" : "get"](url);
    assert.equal(res.status, 401);
  }
});

test("a code of the wrong shape is refused before anything is checked", async () => {
  const admin = await as(1);
  const started = await admin.post("/api/identity-access/start");
  for (const code of ["", "12345", "1234567", "12a456", "      "]) {
    const res = await admin.post("/api/identity-access/verify", { challenge_id: started.body.data.challenge_id, code });
    assert.equal(res.status, 400, `code ${JSON.stringify(code)}`);
    assert.match(res.body.message, /6-digit code/);
  }
});

test("the export's log row says it carried masked contact details - before and after the code (owner, 26 Nov 2026)", async () => {
  await (await as(1)).get("/api/customers/export.csv");
  const before = db.tables.ActivityLog.filter((r) => r.log_type === "Customers exported").at(-1);
  assert.match(before.description, /masked contact details/);

  const admin = await unlocked();
  await admin.get("/api/customers/export.csv");
  const after = db.tables.ActivityLog.filter((r) => r.log_type === "Customers exported").at(-1);
  assert.match(after.description, /masked contact details/);
});
