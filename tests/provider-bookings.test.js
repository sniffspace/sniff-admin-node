const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const request = require("supertest");
const app = require("../src/bootstrap/app");
const { sequelize } = require("../src/bootstrap/database");
const session = require("../src/modules/auth/auth.session");
const provider = require("../src/modules/finance/finance.provider-sync");

const endpoint = "/api/transactions/provider-bookings";

/**
 * Executes the read-only report SQL against isolated booking records with no provider connection.
 *
 * @param {object} t - Node test context.
 * @param {string[]} permissions - Test admin permissions.
 * @returns {object} Booking fixture, HTTP request helper and captured statements.
 */
function fixture(t, permissions = ["finance.view"]) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.function("JSON_UNQUOTE", value => value);
  db.exec(`
    CREATE TABLE dtm_booking (
      id INTEGER PRIMARY KEY, booking_id TEXT COLLATE NOCASE, booking_date TEXT, booking_status TEXT,
      is_deleted INTEGER, payment_method TEXT, paid_from_other NUMERIC, ss_provider TEXT,
      ss_paid_cents INTEGER, ss_fee_cents INTEGER, ss_net_cents INTEGER, ss_sync_status TEXT,
      ss_sync_at TEXT, ss_response TEXT, ss_payment_ref TEXT DEFAULT 'private-payment-ref', user_name TEXT DEFAULT 'private-name'
    );
    CREATE INDEX booking_code ON dtm_booking(booking_id,id);
    CREATE INDEX report_date ON dtm_booking(booking_date,id);
    INSERT INTO dtm_booking(id,booking_id,booking_date,booking_status,is_deleted,payment_method,paid_from_other,
      ss_provider,ss_paid_cents,ss_fee_cents,ss_net_cents,ss_sync_status,ss_sync_at,ss_response) VALUES
      (1,'50093B','2026-10-04 00:00:00','4',0,'1',10.01,'stripe',1001,51,950,'synced','2026-10-03 17:35:12',
        '{"code":"matched","status":"succeeded","currency":"AUD","source":"stripe_intent","http_status":200,"raw":"private-value"}'),
      (2,'50093B','2026-10-04 23:59:59','3',0,'0',14.99,'paypal',1499,49,1450,'synced','2026-10-04 15:00:00',
        '{"status":"COMPLETED","currency":"AUD","source":"paypal_capture","http_status":201,"token":"private-value"}'),
      (3,'553','2026-10-05 00:00:00','1',NULL,'1',3.50,NULL,NULL,NULL,NULL,'pending',NULL,NULL),
      (4,'123','2026-10-03 00:00:00','1',0,'0',8,'paypal',800,24,776,'retry',NULL,
        '{"status":"private-name","source":"private-payment-ref","currency":"private-key","http_status":"secret","code":"private-value"}'),
      (5,'144','2026-10-05 00:00:00','1',0,'1',1,'stripe',100,NULL,NULL,'review',NULL,'{"code":"invalid_settlement"}'),
      (6,'112','2026-10-06 00:00:00','1',0,'0',1,'paypal',NULL,NULL,NULL,'skipped',NULL,NULL),
      (7,'007','2026-10-07 00:00:00','1',1,'1',10,'stripe',1000,5,995,'synced',NULL,NULL),
      (8,'008','2026-10-08 00:00:00','4',0,'2',0,NULL,NULL,NULL,NULL,'pending',NULL,NULL),
      (9,'009','2026-10-09 00:00:00','4',0,'1',0,NULL,NULL,NULL,NULL,'pending',NULL,NULL),
      (10,'010','2026-10-10 00:00:00','0',0,'1',10,NULL,NULL,NULL,NULL,'pending',NULL,NULL),
      (11,'011','2026-10-11 00:00:00','1',0,'1',12,'paypal',1200,21,1179,'synced',NULL,NULL),
      (12,'012','2026-10-12 00:00:00','1',0,'1',12,'stripe',1200,NULL,1179,'synced',NULL,NULL),
      (13,'013','2026-10-13 00:00:00','1',0,'3',1,NULL,NULL,NULL,NULL,'pending',NULL,NULL);
  `);
  t.mock.method(provider, "availability", async () => true);
  t.mock.method(session, "resolveSession", async () => ({
    ok: true, admin: { id: 1, permissions }, user: { id: 1 }, authId: 99,
  }));
  const reads = [];
  t.mock.method(sequelize, "query", async (sql, { replacements = {} } = {}) => {
    assert.match(sql, /^\s*(?:\/\*M!100101 SET STATEMENT [^*]+\*\/ )?SELECT\b/i);
    assert.doesNotMatch(sql, /ss_payment_ref|user_name|transcation_id|\bSELECT\s+\*/i);
    const values = [];
    const statement = sql.replace(/:(\w+)/g, (_, key) => {
      assert.ok(Object.hasOwn(replacements, key), key);
      const parts = [replacements[key]].flat();
      values.push(...parts);
      return parts.map(() => "?").join(", ");
    });
    reads.push({ sql, plan: db.prepare("EXPLAIN QUERY PLAN " + statement).all(...values) });
    return [db.prepare(statement).all(...values)];
  });
  const get = (params = {}) => request(app).get(endpoint).set("Authorization", "Bearer unit").query(params);
  return { db, reads, get };
}

test("the provider report counts paid visits once and shows only confirmed provider amounts and public response fields", async t => {
  const { get, reads } = fixture(t);
  const result = await get().expect(200);
  assert.equal(result.body.success, "1");
  const { rows, total, summary } = result.body.data;
  assert.equal(total, 8);
  assert.deepEqual(summary, { synced: 2, paid_cents: 2500, fee_cents: 100, net_cents: 2400 });
  assert.deepEqual(rows.map(r => r.id), [12, 11, 6, 5, 3, 2, 1, 4]);
  const stripe = rows.find(row => row.id === 1);
  assert.equal(stripe.provider, "stripe");
  assert.equal(stripe.sync_at, "2026-10-03T17:35:12.000Z");
  assert.equal(stripe.response.status, "succeeded");
  assert.equal(stripe.response.source, "stripe_intent");
  assert.equal(stripe.response.http_status, 200);
  assert.equal(stripe.response.currency, "AUD");
  assert.equal(stripe.response.code, "matched");
  assert.equal(rows.find(row => row.id === 5).response.code, "invalid_settlement");
  assert.equal(rows.find(row => row.id === 2).provider, "paypal");
  for (const row of rows.filter(r => r.id > 2)) {
    assert.deepEqual([row.paid_cents, row.fee_cents, row.net_cents], [null, null, null]);
  }
  assert.equal(rows.find(row => row.id === 4).response, null);
  assert.doesNotMatch(result.text, /private-|secret|ss_payment_ref|user_name|token|raw/);
  assert.equal(reads.length, 1, "rows and totals must use the same settlement snapshot");
  for (const { sql } of reads) {
    assert.match(sql, /MAX_EXECUTION_TIME\([1-9]\d{0,2}\)/);
    assert.match(sql, /max_statement_time=0\./);
  }
});

test("stale or negative provider settlements are held for review and cannot inflate totals", async t => {
  const { db, get } = fixture(t);
  db.exec(`UPDATE dtm_booking SET paid_from_other = 10.02 WHERE id = 1;
    UPDATE dtm_booking SET ss_fee_cents = 1500, ss_net_cents = -1 WHERE id = 2;`);
  const { body: { data } } = await get({ sync_status: "review", search: "#50093B" }).expect(200);
  assert.deepEqual(data.rows.map(row => row.id), [2, 1]);
  assert.deepEqual(data.summary, { synced: 0, paid_cents: 0, fee_cents: 0, net_cents: 0 });
  for (const row of data.rows) assert.deepEqual([row.paid_cents, row.fee_cents, row.net_cents], [null, null, null]);
  const synced = await get({ sync_status: "synced" }).expect(200);
  assert.equal(synced.body.data.total, 0);
});

test("unsafe aggregate amounts fail closed without rounding or leaking stored values", async t => {
  const { get } = fixture(t);
  sequelize.query.mock.mockImplementation(async () => [[{ total: 1, synced: 1, total_paid: "9007199254740992" }]]);
  const result = await get().expect(503);
  assert.equal(result.body.type, "amount_out_of_range");
  assert.doesNotMatch(result.text, /9007199254740992/);
});

test("reference search matches either case and shared public codes, numeric IDs and inclusive calendar days", async t => {
  const { get, reads } = fixture(t);
  for (const search of ["50093B", "  #50093b ", " # 50093B "]) {
    const { body: { data } } = await get({ search }).expect(200);
    assert.deepEqual(data.rows.map(row => row.id), [2, 1]);
    assert.equal(data.summary.synced, 2);
  }
  assert.ok(reads.some(r => r.plan.some(p => /booking_code/.test(p.detail))));
  const exact = await get({ search: "#4" }).expect(200);
  assert.deepEqual(exact.body.data.rows.map(r => r.id), [4]);
  const byCode = await get({ search: "553" }).expect(200);
  assert.deepEqual(byCode.body.data.rows.map(r => r.id), [3]);
  const query = { date_from: "2026-10-04", date_to: "2026-10-04" };
  const range = await get(query).expect(200);
  assert.deepEqual(range.body.data.rows.map(r => r.booking_date), ["2026-10-04", "2026-10-04"]);
  const limited = await get({ ...query, provider: "paypal", sync_status: "synced" }).expect(200);
  assert.deepEqual(limited.body.data.summary, { synced: 1, paid_cents: 1499, fee_cents: 49, net_cents: 1450 });
  const empty = await get({ ...query, sync_status: "pending" }).expect(200);
  assert.deepEqual(empty.body.data.summary, { synced: 0, paid_cents: 0, fee_cents: 0, net_cents: 0 });
  assert.deepEqual(empty.body.data.rows, []);
  const beyond = await get({ ...query, page: 2 }).expect(200);
  assert.deepEqual(beyond.body.data.rows, []);
  assert.equal(beyond.body.data.total, 2);
  assert.equal(beyond.body.data.summary.paid_cents, 2500);
});

test("status choices agree with rows and display incomplete or mismatched provider settlements for review", async t => {
  const { get } = fixture(t);
  for (const [sync_status, expected] of [["synced", [2, 1]], ["pending", [3]], ["retry", [4]], ["review", [12, 11, 5]], ["skipped", [6]]]) {
    const { body: { data } } = await get({ sync_status }).expect(200);
    assert.deepEqual(data.rows.map(r => r.id), expected);
    assert.ok(data.rows.every(r => r.sync_status === sync_status));
    assert.equal(data.summary.paid_cents, sync_status === "synced" ? 2500 : 0);
  }
});

test("server sorting has stable ID ties and the exact amount summary covers all pages", async t => {
  const { db, get } = fixture(t);
  const insert = db.prepare(`INSERT INTO dtm_booking (id,booking_id,booking_date,booking_status,is_deleted,payment_method,
    paid_from_other,ss_provider,ss_paid_cents,ss_fee_cents,ss_net_cents,ss_sync_status)
    VALUES (?,?,'2026-11-01','4',0,'1',1,'stripe',100,0,100,'synced')`);
  for (let id = 101; id <= 112; id++) insert.run(id, String(id));
  for (const sort of ["id","booking_id","booking_date","provider","paid_cents","fee_cents","net_cents","sync_status","sync_at"]) {
    const query = { sort, order: "asc", per_page: 10 };
    const first = (await get(query).expect(200)).body.data;
    const second = (await get({ ...query, page: 2 }).expect(200)).body.data;
    assert.deepEqual(first.summary, { synced: 14, paid_cents: 3700, fee_cents: 100, net_cents: 3600 });
    assert.equal(new Set([...first.rows, ...second.rows].map(r => r.id)).size, 20, sort);
    assert.equal(second.pagination.previous_page, 1);
    assert.equal(second.total_pages, 2);
  }
});

test("unauthorised, invalid and unavailable provider reports never read bookings", async t => {
  const permissions = [];
  const { get, reads } = fixture(t, permissions);
  await request(app).get(endpoint).expect(401);
  await get().expect(403);
  permissions.push("finance.view");
  for (const query of [{ provider: "wallet" }, { sync_status: "raw" }, { date_from: "2026-02-29" },
    { date_from: "2026-01-02", date_to: "2026-01-01" }, { search: "<script>" }, { search: "1".repeat(11) },
    { page: 0 }, { per_page: 101 }, { sort: "user_name" }, { order: "DROP" }, { ss_payment_ref: "secret" }]) {
    await get(query).expect(400);
  }
  assert.equal(provider.availability.mock.callCount(), 0);
  provider.availability.mock.mockImplementation(async () => false);
  const unavailable = await get().expect(503);
  assert.equal(unavailable.body.success, "0");
  assert.equal(reads.length, 0);
});

test("provider time limits produce a retryable error without SQL details or partial totals", async t => {
  const { get } = fixture(t);
  for (const errno of [1969, 3024]) {
    sequelize.query.mock.mockImplementation(async () => { throw Object.assign(new Error("private-driver-detail"), { original: { errno } }); });
    const result = await get().expect(503);
    assert.match(result.body.message, /try again|retry/i);
    assert.doesNotMatch(result.text, /private-driver|SELECT|dtm_/);
  }
});

test("concurrent provider reads reject excess requests and release capacity after completion", { timeout: 15000 }, async t => {
  const { get } = fixture(t);
  const busy = Promise.withResolvers();
  const release = Promise.withResolvers();
  let checking = 0;
  provider.availability.mock.mockImplementation(async () => {
    checking++;
    if (checking === 2) busy.resolve();
    await release.promise;
    return true;
  });
  const inFlight = Promise.all([get().expect(200), get().expect(200)]);
  try {
    await busy.promise;
    const rejected = await get().expect(429);
    assert.equal(rejected.headers["retry-after"], "2");
    assert.equal(provider.availability.mock.callCount(), 2);
  } finally {
    release.resolve();
    await inFlight;
  }
  await get().expect(200);
});
