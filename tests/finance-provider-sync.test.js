const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const { sequelize } = require('../src/bootstrap/database');
const sync = require('../src/modules/finance/finance.provider-sync');

test('only current reconciled external receipts contribute to payment reporting', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE dtm_booking (id INTEGER, ss_sync_status TEXT, ss_provider TEXT, payment_method TEXT,
    paid_from_other NUMERIC, ss_paid_cents INTEGER, ss_fee_cents INTEGER, ss_net_cents INTEGER);
    INSERT INTO dtm_booking VALUES
      (1, 'synced', 'stripe', '1', 4.05, 405, 35, 370),
      (2, 'synced', 'paypal', '0', 5.00, 500, 0, 500),
      (3, 'synced', 'paypal', '2', 5.00, 500, 0, 500),
      (4, 'synced', 'stripe', '1', 7.05, 405, 35, 370),
      (5, 'synced', 'stripe', '1', 4.05, 405, 505, -100),
      (6, 'synced', 'stripe', '0', 4.05, 405, 35, 370),
      (7, 'synced', 'stripe', '1', 4.05, 405, 35, 355),
      (8, 'review', 'stripe', '1', 4.05, 405, 35, 370),
      (9, 'synced', 'stripe', '1', 4.05, 405, NULL, NULL);`);
  const rows = db.prepare(`SELECT id FROM dtm_booking b WHERE ${sync.SYNCED_SQL} ORDER BY id`).all();
  assert.deepEqual(rows.map(row => row.id), [1, 2]);
});

test('provider reporting requires the complete schema, indexed queue and unique capture key', async t => {
  let schema = { fields: 10, queue_columns: 'ss_sync_status,ss_next_sync_at,id', unique_columns: 'ss_provider,ss_payment_ref' };
  t.mock.method(sequelize, 'query', async sql => {
    assert.match(sql, /information_schema\.columns/i);
    assert.match(sql, /information_schema\.statistics/i);
    assert.match(sql, /non_unique\s*=\s*0/i);
    return [[schema]];
  });
  assert.equal(await sync.availability(), true);
  schema = { ...schema, queue_columns: 'ss_next_sync_at,id' };
  assert.equal(await sync.availability(), false);
  schema = { ...schema, queue_columns: 'ss_sync_status,ss_next_sync_at,id', fields: 9 };
  assert.equal(await sync.availability(), false);
  assert.equal((await sync.runBatch()).status, 'unavailable');
});

/**
 * Builds a booking with a known external charge, including a default payment status.
 *
 * @param {number} id - Synthetic booking ID.
 * @param {object} changes - Fields specific to this case.
 * @returns {object} A pending row as seen by the worker.
 */
function booking(id, changes = {}) {
  return { id, booking_status: '4', is_deleted: 0, payment_status: '0', payment_method: '1',
    paid_from_other: '12.05', payment_intent: 'pi_test' + id, transcation_id: 'pi_test' + id,
    payment_response: '{}', ss_sync_status: 'pending', ss_sync_attempts: 0, source_hash: 'hash-' + id, ...changes };
}

/**
 * Returns an exact provider result with an unrelated field that must never be persisted.
 *
 * @param {object} row - The requested booking.
 * @returns {object} A synthetic settlement result.
 */
function settlement(row) {
  return { status: 'synced', provider: 'stripe', paid_cents: 1205, fee_cents: 35, net_cents: 1170,
    reference: 'ch_test' + row.id, code: 'synced',
    response: { status: 'succeeded', source: 'stripe_charge', currency: 'AUD', http_status: 200, secret: 'must-not-appear' } };
}

/**
 * Injects a bounded queue, atomic row claims and a local settlement reader.
 *
 * @param {object[]} seed - Booking fixtures.
 * @param {object} options - Failure and timing controls.
 * @returns {object} The batch runner and captured calls.
 */
function harness(seed, options = {}) {
  const sql = [], writes = [], calls = [], captured = new Set();
  const records = new Map(seed.map(row => [row.id, { ...row }]));
  const query = async (text, args = []) => {
    sql.push(text);
    if (text.includes('GET_LOCK(')) return [{ got: options.busy ? 0 : 1 }];
    if (text.includes('RELEASE_LOCK(')) return [{ released: 1 }];
    if (text.includes('idx_ss_sync_queue')) {
      const eligible = [...records.values()].filter(row => row.ss_sync_status === (text.includes("'retry'") ? 'retry' : 'pending'));
      const sorted = text.includes('id DESC') ? eligible.reverse() : eligible;
      return sorted.slice(0, args.at(-1)).map(({ id }) => ({ id }));
    }
    if (/^SELECT/.test(text)) return args.map(id => records.get(id)).filter(Boolean);
    assert.match(text, /^UPDATE/);
    if (text.includes("ss_sync_status = 'skipped'")) {
      for (const id of args) records.get(id).ss_sync_status = 'skipped';
      return { affectedRows: args.length };
    }
    const [provider, ref, paid, fee, net, status, response, delay, id, oldStatus, attempts, source] = args;
    const row = records.get(id);
    if (options.stale === id || oldStatus !== row.ss_sync_status || attempts !== row.ss_sync_attempts || source !== row.source_hash) {
      return { affectedRows: 0 };
    }
    if (ref && captured.has(ref)) throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' });
    if (ref) captured.add(ref);
    writes.push({ id, provider, ref, paid, fee, net, status, response, delay });
    row.ss_sync_status = status;
    return { affectedRows: 1 };
  };
  const deps = {
    available: async () => true, session: work => work(query),
    readSettlement: async (row, { signal }) => {
      calls.push(row.id);
      assert.ok(signal instanceof AbortSignal);
      return (options.read || settlement)(row, signal);
    },
    now: options.now || (() => 1000), random: () => 0.5,
  };
  return { sql, writes, calls, run: opts => sync.runBatch(opts, deps) };
}

test('default dry run previews a capped indexed queue without claims, provider calls or writes', async () => {
  const h = harness([booking(1), booking(2), booking(3)]);
  const report = await h.run({ limit: 2 });
  assert.equal(report.dry_run, true);
  assert.equal(report.examined, 2);
  assert.equal(report.has_more, true);
  assert.equal(h.calls.length, 0);
  assert.ok(h.sql.every(sql => sql.includes('idx_ss_sync_queue') && sql.includes('LIMIT ?') && !sql.includes('OFFSET')));
  for (const limit of [0, -1, 101, 1.5, '10', Infinity]) await assert.rejects(h.run({ limit }), /limit/i);
  await assert.rejects(h.run({ dryRun: 'false' }), /dry/i);
});

test('new, historical and due rows progress together and terminal captures cannot be repeated', async () => {
  const h = harness([booking(1), booking(2), booking(3, { ss_sync_status: 'retry' }), booking(4), booking(1000000)]);
  const start = sync.revision();
  const result = await h.run({ dryRun: false, limit: 3, actor: { id: 3, user: 'must-not-appear' } });
  assert.ok(sync.revision() > start);
  assert.equal(result.synced, 3);
  assert.deepEqual(h.calls.slice().sort((a, b) => a - b), [1, 3, 1000000]);
  assert.equal(h.writes[0].paid, 1205);
  assert.equal(h.writes[0].fee, 35);
  assert.equal(h.writes[0].net, 1170);
  assert.doesNotMatch(JSON.stringify([result, h.writes]), /must-not-appear/);
  assert.equal((await h.run({ dryRun: false, limit: 100 })).synced, 2);
  assert.equal((await h.run({ dryRun: false, limit: 1 })).examined, 0);
  assert.equal(new Set(h.calls).size, 5);
  assert.ok(h.sql.at(-1).includes('RELEASE_LOCK'));
});

test('a changed booking, a shared charge and a multi-visit amount mismatch cannot double count', async () => {
  const h = harness([booking(1), booking(2), booking(3, { paid_from_other: '4.05' }), booking(4)], {
    stale: 4, read: row => ({ ...settlement(row), reference: 'ch_shared' }),
  });
  const report = await h.run({ dryRun: false });
  assert.deepEqual([report.synced, report.review, report.stale], [1, 2, 1]);
  for (const row of h.writes.filter(item => item.status === 'review')) {
    assert.deepEqual([row.ref, row.paid, row.fee, row.net], [null, null, null, null]);
  }
  assert.ok(h.sql.some(sql => sql.includes('SHA2(') && sql.includes('UPDATE')));
});

test('wallet and deleted rows skip together, unpaid visits remain retryable and transient failures back off', async () => {
  const h = harness([booking(1, { payment_method: '2' }), booking(2, { payment_method: '3' }), booking(3, { is_deleted: 1 }),
    booking(4, { paid_from_other: '0.00' }), booking(5, { ss_sync_attempts: 3 }), booking(6, { ss_sync_attempts: 7 })],
  { read: () => { throw new Error('private provider response'); } });
  const report = await h.run({ dryRun: false });
  assert.deepEqual([report.skipped, report.retry, report.review], [3, 2, 1]);
  assert.deepEqual(h.calls.slice().sort(), [5, 6]);
  assert.ok(h.writes.find(item => item.id === 5).delay >= 240);
  assert.equal(h.writes.find(item => item.id === 4).status, 'retry');
  assert.doesNotMatch(JSON.stringify([report, h.writes]), /private provider/);
});

test('overlapping jobs cannot start a second provider request and time-limited runs leave untouched work queued', async () => {
  const unavailable = harness([booking(1)], { busy: true });
  assert.equal((await unavailable.run({ dryRun: false })).status, 'busy');
  assert.equal(unavailable.calls.length, 0);
  let now = 0;
  const bounded = harness([booking(1), booking(2)], {
    now: () => now, read: row => { now += 60000; return settlement(row); },
  });
  const result = await bounded.run({ dryRun: false });
  assert.equal(bounded.calls.length, 1);
  assert.equal(bounded.writes.length, 0);
  assert.equal(result.has_more, true);
  assert.ok(bounded.sql.at(-1).includes('RELEASE_LOCK'));
});

test('a slow payment read is aborted, rescheduled and cannot retain the advisory lock', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers();
  const slow = harness([booking(1)], {
    read: (row, signal) => { started.resolve(signal); return new Promise(() => {}); },
  });
  const running = slow.run({ dryRun: false });
  const signal = await started.promise;
  t.mock.timers.tick(4501);
  const report = await running;
  assert.equal(signal.aborted, true);
  assert.equal(report.retry, 1);
  assert.equal(JSON.parse(slow.writes[0].response).code, 'provider_timeout');
  assert.ok(slow.sql.at(-1).includes('RELEASE_LOCK'));
});

test('a rate limit pauses the batch and a non-canonical receipt cannot enter the ledger', async () => {
  const throttled = harness([booking(1), booking(2)], {
    read: () => ({ status: 'retry', code: 'provider_busy', response: { http_status: 429 } }),
  });
  const retry = await throttled.run({ dryRun: false });
  assert.equal(retry.has_more, true);
  assert.equal(throttled.calls.length, 1);
  const invalid = harness([booking(1)], { read: row => ({ ...settlement(row), reference: 'not_a_charge' }) });
  assert.equal((await invalid.run({ dryRun: false })).review, 1);
  assert.equal(invalid.writes[0].paid, null);
});

test('the real SQL queue and reader reconcile both providers and detect a payment change during the read', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE dtm_booking (
    id INTEGER PRIMARY KEY, booking_status TEXT DEFAULT '4', is_deleted INTEGER DEFAULT 0,
    payment_status TEXT DEFAULT '0', payment_method TEXT DEFAULT '1', paid_from_other TEXT DEFAULT '12.05',
    paid_from_wallet TEXT DEFAULT '0', total_price TEXT DEFAULT '12.05', discountamout TEXT DEFAULT '0',
    transcation_id TEXT, payment_intent TEXT, payment_response TEXT DEFAULT '{}',
    ss_provider TEXT, ss_payment_ref TEXT, ss_paid_cents INTEGER, ss_fee_cents INTEGER, ss_net_cents INTEGER,
    ss_sync_status TEXT DEFAULT 'pending', ss_sync_at TEXT, ss_next_sync_at TEXT, ss_sync_attempts INTEGER DEFAULT 0,
    ss_response TEXT
  );
  CREATE UNIQUE INDEX uq_ss_provider_ref ON dtm_booking(ss_provider,ss_payment_ref);
  CREATE INDEX idx_ss_sync_queue ON dtm_booking(ss_sync_status,ss_next_sync_at,id);
  INSERT INTO dtm_booking(id,transcation_id,payment_method) VALUES
    (1,'pi_original','1'),(2,'ABCDEF01234567890','0'),(3,'pi_changed','1'),(4,'','2'),(5,'pi_later','1');
  INSERT INTO dtm_booking(id,ss_sync_status,ss_next_sync_at) VALUES
    (6,'retry','2030-01-01 00:00:00'),(7,'synced',NULL);`);
  db.function('SHA2', (value, bits) => value == null ? null : createHash('sha' + bits).update(String(value)).digest('hex'));
  db.function('UTC_TIMESTAMP', () => '2026-01-05 00:00:00');
  db.function('IS_USED_LOCK', name => name === 'test-lock' ? 2 : null);
  db.function('CONNECTION_ID', () => 2);
  const plans = [];
  const query = async (sql, args = []) => {
    if (sql.includes('GET_LOCK(')) return [{ got: 1 }];
    if (sql.includes('RELEASE_LOCK(')) return [{ released: 1 }];
    // SQLite uses different syntax for index hints, interval arithmetic and update aliases.
    const text = sql.replace('FORCE INDEX (idx_ss_sync_queue)', 'INDEXED BY idx_ss_sync_queue')
      .replace('UPDATE dtm_booking b', 'UPDATE dtm_booking AS b')
      .replace('LEFT(b.payment_intent, 121)', 'substr(b.payment_intent, 1, 121)')
      .replace("CONCAT('ss.settlements.', LEFT(SHA2(DATABASE(), 256), 40))", "'test-lock'")
      .replace('DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND)', "datetime(UTC_TIMESTAMP(), '+' || ? || ' seconds')");
    if (text.includes('INDEXED BY')) plans.push(db.prepare('EXPLAIN QUERY PLAN ' + text).all(...args));
    if (text.startsWith('SELECT')) return db.prepare(text).all(...args);
    return { affectedRows: db.prepare(text).run(...args).changes };
  };
  const gateway = require('../src/services/gateway.service');
  t.mock.method(gateway, 'stripeConfigured', () => true);
  t.mock.method(gateway, 'paypalConfigured', () => true);
  t.mock.method(gateway, 'stripeGet', async path => {
    const id = path.split('/').at(-1).split('?')[0];
    if (id === 'pi_changed') db.exec("UPDATE dtm_booking SET paid_from_other = '7.05' WHERE id = 3");
    if (id === 'pi_later') return { ok: false, status: 503 };
    const charge = { id: 'ch_' + id.slice(3), captured: true, paid: true, currency: 'aud', amount_captured: 1205,
      payment_intent: id, balance_transaction: { currency: 'aud', amount: 1205, fee: 35, net: 1170 } };
    return { ok: true, status: 200, body: { id, status: 'succeeded', currency: 'aud', amount_received: 1205, latest_charge: charge } };
  });
  t.mock.method(gateway, 'paypalGet', async () => {
    const amount = { value: '12.05', currency_code: 'AUD' };
    const capture = { id: 'CAPTURE1234567890', status: 'COMPLETED', amount, seller_receivable_breakdown: {
      gross_amount: amount, paypal_fee: { value: '0.55', currency_code: 'AUD' }, net_amount: { value: '11.50', currency_code: 'AUD' },
    } };
    return { ok: true, status: 200, body: { id: 'ABCDEF01234567890', purchase_units: [{ payments: { captures: [capture] } }] } };
  });
  const deps = { available: async () => true, session: work => work(query), random: () => 0.5 };
  const out = await sync.runBatch({ dryRun: false, limit: 99 }, deps);
  assert.deepEqual([out.synced, out.skipped, out.retry, out.stale], [2, 1, 1, 1]);
  assert.equal(plans.length, 3);
  for (const plan of plans) {
    assert.match(plan[0].detail, /SEARCH.*COVERING INDEX idx_ss_sync_queue/);
    assert.ok(plan.every(step => !/TEMP B-TREE/.test(step.detail)));
  }
  const rows = db.prepare('SELECT * FROM dtm_booking ORDER BY id').all();
  assert.deepEqual(rows.map(row => row.ss_sync_status), ['synced', 'synced', 'pending', 'skipped', 'retry', 'retry', 'synced']);
  assert.deepEqual(rows.slice(0, 2).map(row => [row.ss_provider, row.ss_paid_cents, row.ss_fee_cents, row.ss_net_cents]),
    [['stripe', 1205, 35, 1170], ['paypal', 1205, 55, 1150]]);
  assert.equal(rows[4].ss_next_sync_at, '2026-01-05 00:01:00');
  assert.equal(JSON.parse(rows[0].ss_response).code, 'matched');
  assert.equal(JSON.parse(rows[1].ss_response).source, 'paypal_order');
  assert.equal(rows[2].ss_paid_cents, null);
});

test('the CLI defaults to a dry run and refuses malformed or repeated flags', () => {
  const { parseArgs } = require('../scripts/sync-booking-providers');
  assert.deepEqual(parseArgs([]), { dryRun: true, limit: 25 });
  assert.deepEqual(parseArgs(['--apply', '--limit=100']), { dryRun: false, limit: 100 });
  for (const args of [['--apply=yes'], ['--limit=-1'], ['--limit=101'], ['--apply', '--apply'], ['--unknown']]) {
    assert.throws(() => parseArgs(args));
  }
});
