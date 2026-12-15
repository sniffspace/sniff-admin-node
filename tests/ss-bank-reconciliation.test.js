const { test } = require("node:test");
const assert = require("node:assert/strict");
const { installLedger } = require("./_sqlite-ledger");
const provider = require("../src/modules/finance/finance.provider-sync");
const { ledger } = require("../src/modules/finance/finance.ss-bank");
const { report } = require("../src/modules/finance/provider-bookings.helper");
const { query } = require("../src/modules/finance/provider-bookings.validator");

/**
 * Runs both reports against the same synthetic receipts, including a wallet-only purchase.
 *
 * @param {import("node:test").TestContext} t - Owns the database and provider stub.
 * @returns {object} The in-memory ledger and its statement log.
 */
function receipts(t) {
  const engine = installLedger(t);
  const { db } = engine;
  t.mock.method(provider, "availability", async () => true);
  db.function("JSON_UNQUOTE", value => value);
  db.function("LEAST", { varargs: true }, (...values) => Math.min(...values));
  db.function("GREATEST", { varargs: true }, (...values) => Math.max(...values));
  db.exec(`
    ALTER TABLE dtm_booking ADD COLUMN total_price NUMERIC DEFAULT 12;
    ALTER TABLE dtm_booking ADD COLUMN payment_method TEXT;
    ALTER TABLE dtm_booking ADD COLUMN paid_from_other NUMERIC;
    ALTER TABLE dtm_booking ADD COLUMN dog_fee NUMERIC;
    ALTER TABLE dtm_booking ADD COLUMN discount_id INTEGER;
    ALTER TABLE dtm_booking ADD COLUMN discount_type TEXT;
    ALTER TABLE dtm_booking ADD COLUMN discountamout NUMERIC;
    ALTER TABLE dtm_booking ADD COLUMN discount_liability TEXT;
    ALTER TABLE dtm_booking ADD COLUMN ss_provider TEXT;
    ALTER TABLE dtm_booking ADD COLUMN ss_sync_status TEXT;
    ALTER TABLE dtm_booking ADD COLUMN ss_paid_cents INTEGER;
    ALTER TABLE dtm_booking ADD COLUMN ss_fee_cents INTEGER;
    ALTER TABLE dtm_booking ADD COLUMN ss_net_cents INTEGER;
    ALTER TABLE dtm_booking ADD COLUMN ss_sync_at TEXT;
    ALTER TABLE dtm_booking ADD COLUMN ss_response TEXT;
    INSERT INTO dtm_booking (id, booking_status, payment_method, paid_from_other, ss_provider, ss_sync_status,
      ss_paid_cents, ss_fee_cents, ss_net_cents) VALUES
      (1,'4','1',7.25,'stripe','synced',725,31,694),
      (2,'4','0',12,'paypal','synced',1200,0,1200),
      (3,'4','1',0,NULL,'pending',NULL,NULL,NULL),
      (4,'1','1',12,'stripe','synced',1200,33,1167),
      (5,'3','0',8,'paypal','synced',800,18,782),
      (6,'4','2',0,NULL,'skipped',NULL,NULL,NULL),
      (7,'4','0',NULL,NULL,'pending',NULL,NULL,NULL);
    UPDATE dtm_booking SET booking_date='2026-02-01', sniffspace_fee=2.2, service_fee=1;
  `);
  return engine;
}

const paging = { limit: 25, offset: 0, sort: "id", order: "asc" };
test("only positive gateway shares enter coverage while all completed visits fund the bank", async t => {
  receipts(t);
  const { ytd, months } = await ledger("2026-02-28");
  for (const period of [ytd, months[1]]) {
    assert.equal(period.bookings, 5);
    assert.equal(period.gateway_bookings, 2);
    assert.equal(period.synced, 2);
    assert.equal(period.other.bookings, 3);
    assert.equal(period.credits_cents, 1600);
    assert.equal(period.stripe.fee_status, "complete");
    assert.equal(period.paypal.fee_status, "complete");
    assert.deepEqual([period.paid_cents, period.fee_cents, period.provider_net_cents], [1925, 31, 1894]);
  }
});

test("completed receipts match the ledger and mixed-case booking filters retain exact gateway splits", async t => {
  receipts(t);
  for (const [booking_state, ids, amounts] of [
    ["Completed", [1, 2], [1925, 31, 1894]], ["upcoming", [4], [1200, 33, 1167]], ["CANCELLED", [5], [800, 18, 782]],
  ]) {
    const { value, error } = query.validate({ booking_state });
    assert.ifError(error);
    const { rows, summary, total } = await report(value, paging);
    assert.deepEqual(rows.map(row => row.id), ids);
    assert.ok(rows.every(row => row.booking_state === booking_state.toLowerCase()));
    assert.equal(total, ids.length);
    assert.deepEqual([summary.paid_cents, summary.fee_cents, summary.net_cents], amounts);
  }
  const split = await report({ booking_state: "completed", provider: "stripe", sync_status: "synced" }, paging);
  assert.deepEqual(split.rows.map(row => row.id), [1]);
  assert.ok(query.validate({ booking_state: "unknown" }).error);
});

test("an oversized, inconsistent fee is excluded and cannot underflow unsigned MySQL cents", async t => {
  const { db } = receipts(t);
  db.exec("UPDATE dtm_booking SET ss_fee_cents=1300, ss_net_cents=0 WHERE id=2");
  const { ytd } = await ledger("2026-02-28");
  assert.equal(ytd.synced, 1);
  assert.equal(ytd.provider_net_cents, 694);
  assert.equal(ytd.paypal.fee_status, "review");
  assert.doesNotMatch(provider.SYNCED_SQL, /ss_paid_cents\s*-\s*b\.ss_fee_cents/);
});

test("empty or mixed rates cannot imply a fixed percentage or a flat processing fee", async t => {
  const { db } = receipts(t);
  db.exec(`UPDATE dtm_booking SET service_fee=0.50, sniffspace_fee=2.30 WHERE id=1;
    UPDATE dtm_booking SET service_fee=1.50, sniffspace_fee=2.10 WHERE id=2;`);
  const { ytd, months } = await ledger("2026-02-28");
  assert.equal(ytd.commission_cents, 1100);
  assert.equal(ytd.processing_cents, 500);
  assert.equal(months[1].standard_rates, false);
  assert.equal(ytd.standard_rates, false);
  assert.equal(months[0].standard_rates, false);
  db.exec("UPDATE dtm_booking SET service_fee=1, sniffspace_fee=2.20");
  assert.equal((await ledger("2026-02-28")).ytd.standard_rates, true);
});

test("filtered monthly figures come from all matching receipts, including when the requested page is empty", async t => {
  const { asked } = receipts(t);
  for (const offset of [0, 1, 300]) {
    const q = { period: "1", date_from: "2026-02-01", date_to: "2026-02-28", provider: "stripe", sync_status: "synced" };
    const checked = query.validate(q);
    assert.ifError(checked.error);
    const result = await report(checked.value, { ...paging, offset, limit: 1 });
    assert.equal(result.total, 2);
    assert.equal(result.period.completed, 1);
    assert.deepEqual(result.rows.map(row => row.id), offset === 0 ? [1] : offset === 1 ? [4] : []);
    assert.equal(result.period.stripe.paid_cents, 1925);
    assert.equal(result.period.paypal.bookings, 0);
    assert.equal(result.period.credits_cents, 320);
    assert.equal(result.period.gross_cents, 1100);
    assert.equal(result.period.provider_net_cents, 1861);
    assert.equal(result.period.fee_cents, 64);
    assert.equal(result.period.balance_cents, null);
    assert.equal(result.period.debits_cents, null);
    assert.equal(result.period.net_cents, null);
  }
  assert.equal(asked.length, 3);
});

test("the all-provider selection does not duplicate rows or include reversed bookings in earned fees", async t => {
  receipts(t);
  const result = await report({ period: "1" }, paging);
  assert.deepEqual(result.rows.map(row => row.id), [1, 2, 4, 5]);
  assert.equal(result.period.completed, 2);
  assert.equal(result.period.credits_cents, 640);
  assert.equal(result.period.paid_cents, 3925);
  assert.equal(result.period.fee_cents, 82);
  assert.equal(result.period.provider_net_cents, 3843);
  assert.equal(result.period.paid_cents, result.summary.paid_cents);
  const empty = await report({ period: "1", date_from: "2026-03-01" }, paging);
  assert.equal(empty.total, 0);
  assert.equal(empty.period.bookings, 0);
  assert.equal(empty.period.paid_cents, 0);
  const cancelled = await report({ period: "1", booking_state: "cancelled" }, paging);
  assert.equal(cancelled.period.credits_cents, 0);
  assert.equal(cancelled.period.paid_cents, 800);
});

test("only authorised booking readers receive the page's visit details, masked until access is granted", async t => {
  const { db } = receipts(t);
  const { identity } = require("../src/services/identity.service");
  const lookup = t.mock.method(identity, "forList", async () => ({ ok: true, byId: new Map([[81, { lastname: "Example", email: "real@example.org" }]]) }));
  db.exec(`ALTER TABLE dtm_booking ADD COLUMN user_name TEXT;
    ALTER TABLE dtm_booking ADD COLUMN space_name TEXT;
    ALTER TABLE dtm_booking ADD COLUMN space_owner_name TEXT;
    ALTER TABLE dtm_booking ADD COLUMN checkin_time TEXT;
    ALTER TABLE dtm_booking ADD COLUMN checkout_time TEXT;
    ALTER TABLE dtm_booking ADD COLUMN user_email TEXT;
    ALTER TABLE dtm_booking ADD COLUMN space_owner_email TEXT;
    CREATE TABLE dtm_booking_dog(booking_id INTEGER);
    INSERT INTO dtm_booking_dog VALUES (1),(1);
    UPDATE dtm_booking SET user_id=81,user_name='Visitor',space_name='Garden',user_email='masked@example.org' WHERE id=1;
    INSERT INTO dtm_user(id,firstname) VALUES(81,'Visitor');`);
  const opts = { ...paging, limit: 1 };
  const restricted = await report({}, opts);
  assert.equal(restricted.rows[0].visit, undefined);
  const hidden = await report({}, opts, { visits: true, revealed: false });
  assert.equal(hidden.rows[0].visit.guest.email, "masked@example.org");
  assert.equal(hidden.rows[0].visit.dogs, 2);
  assert.equal(lookup.mock.callCount(), 0);
  const shown = await report({}, opts, { visits: true, revealed: true });
  assert.equal(shown.rows[0].visit.guest.email, "real@example.org");
  assert.equal(lookup.mock.callCount(), 1);
  assert.deepEqual(shown.summary, hidden.summary);
});

test("booking and wallet totals cover the full selection while provider fees use verified receipts only", async t => {
  const { db } = receipts(t);
  db.exec(`ALTER TABLE dtm_booking ADD COLUMN paid_from_wallet NUMERIC DEFAULT 0;
    UPDATE dtm_booking SET paid_from_wallet=2, discountamout=2.75 WHERE id=1;
    UPDATE dtm_booking SET ss_sync_status='pending' WHERE id=4;`);
  for (const period of [undefined, "1"]) {
    const result = await report({ period, provider: "stripe", amounts: "1" }, { ...paging, limit: 1 });
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].booking_cents, 1200);
    assert.equal(result.rows[0].guest_cents, 925);
    assert.equal(result.rows[0].wallet_cents, 200);
    assert.equal(result.rows[0].paid_cents, 725);
    assert.deepEqual(result.summary, { booking_cents: 2400, guest_cents: 2125, wallet_cents: 200,
      synced: 1, paid_cents: 725, fee_cents: 31, net_cents: 694 });
  }
  const all = await report({ period: "1", amounts: "1" }, { ...paging, offset: 99 });
  assert.equal(all.summary.booking_cents, 4800);
  assert.equal(all.summary.guest_cents, 4525);
  assert.equal(all.summary.wallet_cents, 200);
  assert.deepEqual(all.rows, []);
});

test("custom amounts combine across the whole result, including verified zero fees and pending receipts", async t => {
  const { db } = receipts(t);
  db.exec("UPDATE dtm_booking SET ss_sync_status='pending' WHERE id=4");
  const { value, error } = query.validate({ period: "1", fee_min: "0", fee_max: "0.00", net_min: "12.00", guest_max: "12",
    provider: "PayPal", date_from: "2026-02-01", date_to: "2026-02-01" });
  assert.ifError(error);
  assert.deepEqual((await report(value, paging)).rows.map(row => row.id), [2]);
  assert.deepEqual((await report({ fee_min: 0 }, paging)).rows.map(row => row.id), [1, 2, 5]);
  assert.deepEqual((await report({ paid_min: 7.25, paid_max: 7.25 }, paging)).rows.map(row => row.id), [1]);
  for (const bad of [{ net_min: "-1" }, { guest_min: "0.001" }, { fee_min: "1e4" }, { paid_min: "100000000" },
    { fee_min: "0.01", fee_max: "0" }, { date_to: "2026-02-29" }, { fee_min: ["0", "1"] }]) {
    assert.ok(query.validate(bad).error);
  }
  assert.ifError(query.validate({ guest_max: "99999999.99" }).error);
});

test("custom ledger dates include wallet visits and only the Sydney day's debits", async t => {
  const { db, asked } = receipts(t);
  db.exec(`INSERT INTO dtm_dog_transaction(type,description,amount,created_date) VALUES
    ('c','Credit by Sniffspace',40,'2026-01-31 12:59:59'),
    ('c','Credit by Sniffspace',3,'2026-01-31 13:00:00'),
    ('c','Credit by Sniffspace',1,'2026-02-01 12:59:59'),
    ('c','Credit by Sniffspace',70,'2026-02-01 13:00:00')`);
  const range = { period: "1", date_from: "2026-02-01", date_to: "2026-02-01" };
  const result = await report(range, paging);
  assert.equal(result.total, 4);
  assert.equal(result.date_ledger.bookings, 5);
  assert.equal(result.date_ledger.debits_cents, 400);
  assert.equal(result.date_ledger.net_cents, 1200);
  assert.equal(result.date_ledger.balance_cents, null);
  assert.ok(asked.every(sql => !sql.includes("1000-01-01") || !sql.includes("UNION ALL")));
  assert.equal((await report({ ...range, fee_max: 0 }, paging)).date_ledger, undefined);
});

test("concurrent identical reports share a bounded read without caching any money after completion", async t => {
  const { asked, db } = receipts(t);
  const reads = Array.from({ length: 24 }, () => report({ provider: "stripe" }, paging));
  const results = await Promise.all(reads);
  assert.equal(asked.length, 1);
  assert.ok(results.every(result => result.total === 2));
  db.exec("UPDATE dtm_booking SET is_deleted=1 WHERE id=1");
  assert.equal((await report({ provider: "stripe" }, paging)).total, 1);
  assert.equal(asked.length, 2);
});

test("derive net once from checked paid and fee cents and avoid repeating receipt checks for amount filters", async t => {
  const { db, asked } = receipts(t);
  db.exec(`ALTER TABLE dtm_booking ADD COLUMN paid_from_wallet NUMERIC DEFAULT 0;
    UPDATE dtm_booking SET discountamout=13.01 WHERE id=1;
    UPDATE dtm_booking SET discountamout=0.01 WHERE id=2;
    UPDATE dtm_booking SET total_price=-0.01 WHERE id=4;
    UPDATE dtm_booking SET ss_fee_cents=9999 WHERE id=5;`);
  const result = await report({ amounts: "1", net_min: "0.00", period: "1" }, paging);
  assert.equal(result.summary.guest_cents, 1199);
  assert.equal(result.summary.paid_cents, 3125);
  assert.equal(result.summary.fee_cents, 64);
  assert.equal(result.summary.net_cents, 3061);
  assert.equal(result.period.provider_net_cents, 3061);
  assert.equal(result.rows.length, 3);
  assert.doesNotMatch(asked[0], /SUM\(\(CASE WHEN [^)]*?b\.ss_sync_status|SUM\(b\.ss_net_cents\)/);
  assert.equal((await ledger("2026-02-28")).ytd.provider_net_cents, 1894);
  assert.doesNotMatch(asked[1], /THEN b\.ss_net_cents END\) AS net_cents/);
});
