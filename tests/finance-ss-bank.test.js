const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { installLedger } = require("./_sqlite-ledger");
const fakeDb = require("./_fake-db");
const laravel = require("../src/services/laravel.service");

const URL = "/api/transactions/ss-bank";

/**
 * Adds the booking fields used by the platform ledger to the isolated SQL test fixture.
 *
 * @param {import("node:test").TestContext} t - The test that owns the in-memory database.
 * @returns {object} The in-memory SQL fixture and its query log.
 */
function fixture(t) {
  const engine = installLedger(t);
  t.mock.method(require("../src/modules/finance/finance.provider-sync"), "availability", async () => false);
  const { db } = engine;
  db.function("LEAST", { varargs: true }, (...values) => Math.min(...values));
  db.function("GREATEST", { varargs: true }, (...values) => Math.max(...values));
  for (const column of ["total_price NUMERIC", "payment_method TEXT", "paid_from_other NUMERIC", "dog_fee NUMERIC", "discount_id INTEGER",
    "discount_type TEXT", "discountamout NUMERIC", "discount_liability TEXT"]) {
    db.exec(`ALTER TABLE dtm_booking ADD COLUMN ${column}`);
  }
  return engine;
}

test("SS Bank derives monthly balances, YTD and dashboard totals from the same platform entries", async (t) => {
  const { db, asked } = fixture(t);
  db.exec(`
    INSERT INTO dtm_booking (booking_date, booking_status, is_deleted, payment_method, total_price, sniffspace_fee, service_fee, dog_fee, discount_id, discount_type, discountamout, discount_liability) VALUES
      ('2025-12-31', '4', 0, '0', 101, 20, 1, 0, NULL, NULL, 0, NULL),
      ('2026-01-01', '4', 0, '1', 51, 10, 1, 0, NULL, NULL, 0, NULL),
      ('2026-01-31', '4', NULL, '0', 26.55, 5.11, 1, 1, 7, 'coupon', 3.25, '2'),
      ('2026-03-01', '4', 0, '2', 15.37, 2.59, NULL, 0, 8, 'giftcard', 8, '2'),
      ('2026-03-04', '3', 0, '1', 999, 999, 9, 0, NULL, NULL, 0, NULL),
      ('2026-03-04', '4', 1, '1', 999, 999, 9, 0, NULL, NULL, 0, NULL),
      ('2026-03-06', '4', 0, '1', 999, 999, 9, 0, NULL, NULL, 0, NULL);
    INSERT INTO dtm_dog_transaction (created_date, type, description, amount) VALUES
      ('2025-12-31 12:59:59', 'c', 'Credit by Sniffspace', 1),
      ('2025-12-31 13:00:00', 'c', 'Credit by Sniffspace', 0.01),
      ('2026-01-31 12:59:59', 'c', 'Sniffspace Credit - booking cancellation for ID 50023', 5),
      ('2026-01-31 13:00:00', 'c', 'Credit by Sniffspace', 15),
      ('2026-03-01 11:00:00', 'c', 'Credit - booking cancellation for ID 50024', 50),
      ('2026-03-01 11:00:00', 'd', 'Refund to credit card', 99),
      ('2026-03-01 11:00:00', 'd', 'Credit by Sniffspace', 55),
      ('2026-03-05 13:00:00', 'c', 'Credit by Sniffspace', 55);
  `);
  const bank = require("../src/modules/finance/finance.ss-bank");
  const { year, months, ytd } = await bank.ledger("2026-03-05");
  assert.equal(year, 2026);
  assert.equal(asked.length, 2);
  assert.ok(asked.every((sql) => /^\s*SELECT/i.test(sql)));
  assert.deepEqual(months.map((m) => [m.bookings, m.credits_cents, m.debits_cents, m.net_cents, m.balance_cents]), [
    [2, 1711, 501, 1210, 3210], [0, 0, 1500, -1500, 1710], [1, 259, 0, 259, 1969],
  ]);
  assert.equal(months[0].stripe.host_cents, 4000);
  assert.equal(months[0].paypal.host_cents, 1619);
  assert.equal(months[0].stripe_fees_cents, null);
  assert.equal(months[0].stripe.paid_cents, null);
  assert.equal(months[0].stripe_share, null);
  assert.equal(months[0].paypal_fees_cents, null);
  assert.equal(months[2].other.gross_cents, 1537);
  assert.equal(months[2].stripe.fee_cents, 0);
  assert.equal(months[2].stripe_share, null);
  assert.equal(ytd.gross_cents, 9092);
  assert.equal(ytd.host_cents, 6897);
  assert.equal(ytd.refunds, 1);
  assert.equal(ytd.admin_credits, 2);
  assert.equal(ytd.net_cents, -31);
  assert.equal(ytd.balance_cents, 1969);
  assert.deepEqual(await bank.summary({ from: "2026-01-31", to: "2026-02-01" }, "2026-03-05"), {
    balance_cents: 1969, credits_cents: 611, refunds_cents: 500, admin_credits_cents: 1500,
  });
});

test("shows only complete synced figures, preserving genuine zero fees and flagging incomplete coverage", async (t) => {
  const { db } = fixture(t);
  const provider = require("../src/modules/finance/finance.provider-sync");
  provider.availability.mock.mockImplementation(async () => true);
  db.exec(`
    ALTER TABLE dtm_booking ADD COLUMN ss_sync_status TEXT;
    ALTER TABLE dtm_booking ADD COLUMN ss_provider TEXT;
    ALTER TABLE dtm_booking ADD COLUMN ss_paid_cents INTEGER;
    ALTER TABLE dtm_booking ADD COLUMN ss_fee_cents INTEGER;
    ALTER TABLE dtm_booking ADD COLUMN ss_net_cents INTEGER;
    INSERT INTO dtm_booking (booking_date, booking_status, payment_method, total_price, sniffspace_fee, service_fee,
      ss_provider, ss_sync_status, ss_paid_cents, ss_fee_cents, ss_net_cents, paid_from_other) VALUES
      ('2026-01-01', '4', '1', 41, 8, 1, 'stripe', 'synced', 3000, 51, 2949, 30),
      ('2026-01-02', '4', '0', 11, 2, 1, 'paypal', 'synced', 1000, 0, 1000, 10),
      ('2026-01-03', '4', '1', 11, 2, 1, 'stripe', 'review', 9999, 2, 9997, 11),
      ('2026-02-05', '4', '1', 21, 4, 1, 'stripe', 'pending', NULL, NULL, NULL, 21),
      ('2026-02-06', '4', '0', 41, 8, 1, 'paypal', 'synced', 1000, NULL, NULL, 10),
      ('2026-02-07', '4', '0', 41, 8, 1, 'paypal', 'review', NULL, NULL, NULL, 41),
      ('2026-02-08', '4', '1', 41, 8, 1, 'stripe', 'retry', NULL, NULL, NULL, 41),
      ('2026-03-01', '4', '1', 51, 10, 1, 'stripe', 'synced', 5000, 85, 4915, 50),
      ('2026-03-02', '4', '0', 51, 10, 1, 'paypal', 'synced', 5100, 85, 5015, 50),
      ('2026-03-03', '4', '0', 51, 10, 1, 'paypal', 'synced', 5000, 5001, -1, 50),
      ('2026-03-04', '4', '0', 51, 10, 1, 'stripe', 'synced', 5000, 85, 4915, 50);
  `);
  const bank = require("../src/modules/finance/finance.ss-bank");
  const { sync_available, months: [jan, feb], ytd } = await bank.ledger("2026-03-05");
  assert.equal(sync_available, true);
  assert.deepEqual([jan.stripe.synced, jan.stripe.bookings, jan.stripe.paid_cents, jan.stripe.fee_cents, jan.stripe.net_cents], [1, 2, 3000, 51, 2949]);
  assert.equal(jan.stripe_share, 75);
  assert.equal(jan.stripe_fees_cents, 51);
  assert.equal(jan.paypal_fees_cents, 0);
  assert.equal(jan.net_cents, 1500, "gateway fees are informational only");
  assert.equal(feb.paypal.paid_cents, null);
  assert.equal(feb.paypal.fee_status, "review");
  assert.equal(feb.stripe.fee_status, "retry");
  assert.equal(jan.stripe.fee_status, "partial");
  assert.equal(jan.paypal.fee_status, "complete");
  assert.equal(feb.stripe_share, null);
  assert.equal(ytd.stripe.synced, 2);
  assert.equal(ytd.stripe.paid_cents, 8000);
  assert.equal(ytd.stripe.net_cents, 7864);
  assert.equal(ytd.stripe_fees_cents, 136);
  assert.equal(ytd.paypal.synced, 1);
  assert.equal(ytd.paypal.paid_cents, 1000);
  assert.equal(ytd.paypal.net_cents, 1000);
});

test("an empty year preserves its opening balance and skips zero dates", async (t) => {
  const { db } = fixture(t);
  db.exec(`INSERT INTO dtm_booking (booking_date, booking_status, total_price, sniffspace_fee, service_fee)
    VALUES ('0000-00-00', '4', 51, 10, 1), ('2025-11-01', '4', 51, 10.01, 1)`);
  const { ledger } = require("../src/modules/finance/finance.ss-bank");
  const { months, ytd } = await ledger("2026-12-31");
  assert.equal(months.length, 12);
  assert.ok(months.every((m) => m.balance_cents === 1101 && m.net_cents === 0));
  assert.equal(ytd.bookings, 0);
  assert.equal(ytd.stripe_fees_cents, 0);
  assert.equal(ytd.stripe.fee_status, "empty");
});

test("coalesces only concurrent equal periods and gives each query a hard execution budget", async (t) => {
  const { asked } = fixture(t);
  const { ledger, summary } = require("../src/modules/finance/finance.ss-bank");
  const day = "2026-06-01";
  const range = { from: day, to: day };
  const concurrent = Array.from({ length: 10 }, () => ledger(day));
  await Promise.all([...concurrent, summary(range, day), summary(range, day), summary({ ...range, from: "2026-05-01" }, day)]);
  assert.equal(asked.length, 6);
  assert.ok(asked.every((sql) => /MAX_EXECUTION_TIME\(\d+\)/.test(sql)));
  await ledger(day);
  assert.equal(asked.length, 8, "no cached money survives the request");
});

test("SS Bank needs finance.view, validates its empty query and never opens the guest wallet routes", async (t) => {
  const app = require("../src/bootstrap/app");
  const db = fakeDb.install({
    Roll: [{ id: 1, name: "Administrator", access_level: "all", access_type: "all" },
      { id: 7, name: "Finance viewer", access_level: "admin", access_type: "selected" },
      { id: 11, name: "Other", access_level: "admin", access_type: "selected" }],
    ModuleAction: [{ id: 400, module_key: "mod_admintransaction", action: "transaction" }],
    RollAction: [{ roll_id: 7, action_id: 400 }],
    User: [1, 7, 11].map((id) => ({ id, firstname: "Admin", lastname: "A***", email: "x", roll_id: id,
      active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" })),
  });
  t.after(() => db.restore());
  t.mock.method(laravel, "checkEmailPassword", async (email) => ({
    result: "valid", user: { id: Number(email.split("@")[0]), email, lastname: "Admin" },
  }));
  assert.equal((await request(app).get(URL)).status, 401);
  const tokens = {};
  for (const id of [1, 7, 11]) {
    const result = await request(app).post("/api/auth/sign-in").send({ email: `${id}@t.example`, password: "pw" });
    tokens[id] = `Bearer ${result.body.data.token}`;
  }
  assert.equal((await request(app).get(URL).set("Authorization", tokens[11])).status, 403);
  assert.equal((await request(app).get(URL + "?amount=100").set("Authorization", tokens[7])).status, 400);
  assert.equal((await request(app).get("/api/sniffbank").set("Authorization", tokens[7])).status, 404);
  const bank = require("../src/modules/finance/finance.ss-bank");
  t.mock.method(bank, "ledger", async () => ({ year: 2026, months: [], ytd: { balance_cents: 0 } }));
  const result = await request(app).get(URL).set("Authorization", tokens[7]);
  assert.equal(result.status, 200);
  assert.equal(result.body.success, "1");
  assert.equal(result.body.type, "ss_bank");
  assert.equal(result.body.data.ytd.balance_cents, 0);
  for (const cause of [new Error("MAX_EXECUTION_TIME"), Object.assign(new Error("Database read failed"), { original: { code: "ER_QUERY_TIMEOUT" } })]) {
    bank.ledger.mock.mockImplementation(async () => { throw cause; });
    const timeout = await request(app).get(URL).set("Authorization", tokens[7]);
    assert.equal(timeout.status, 503);
    assert.equal(timeout.body.data ?? null, null);
    assert.match(timeout.body.message, /no partial totals/i);
  }

  const sync = `${URL}/sync`;
  const provider = require("../src/modules/finance/finance.provider-sync");
  const activity = t.mock.method(require("../src/helpers/log.helper"), "writeActivity", async () => true);
  const batch = t.mock.method(provider, "runBatch", async () => ({
    status: "ok", dry_run: false, limit: 5, examined: 5, synced: 2, retry: 1, review: 1, skipped: 1, stale: 0,
    has_more: true, elapsed_ms: 250, ss_response: { private: "excluded" },
  }));
  assert.equal((await request(app).post(sync).send({})).status, 401);
  assert.equal((await request(app).post(sync).set("Authorization", tokens[7]).send({})).status, 403);
  assert.equal((await request(app).post(sync).set("Authorization", tokens[1]).send({ limit: 1000 })).status, 400);
  assert.equal((await request(app).post(sync + "?dryRun=false").set("Authorization", tokens[1]).send({})).status, 400);
  assert.equal(batch.mock.callCount(), 0);
  const applied = await request(app).post(sync).set("Authorization", tokens[1]).send({});
  assert.equal(applied.status, 200);
  assert.equal(applied.body.data.synced, 2);
  assert.equal(applied.body.data.has_more, true);
  assert.equal(batch.mock.callCount(), 1);
  const options = batch.mock.calls[0].arguments[0];
  assert.equal(options.dryRun, false);
  assert.equal(options.limit, 5);
  assert.equal(options.actor.id, 1);
  assert.equal(activity.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify([applied.body, activity.mock.calls[0].arguments[0]]), /ss_response|excluded/);
  for (const [status, code] of [["busy", 409], ["unavailable", 503]]) {
    batch.mock.mockImplementation(async () => ({ status }));
    const result = await request(app).post(sync).set("Authorization", tokens[1]).send({});
    assert.equal(result.status, code);
    assert.equal(result.body.success, "0");
  }
});
