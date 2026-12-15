const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const request = require('supertest');
const app = require('../src/bootstrap/app');
const { sequelize } = require('../src/bootstrap/database');
const { forgetRolls } = require('../src/helpers/customer-rule.helper');
const dashboard = require('../src/modules/dashboard/dashboard.helper');
const queries = require('../src/modules/dashboard/dashboard.queries');
const sync = require('../src/modules/finance/finance.provider-sync');
const laravel = require('../src/services/laravel.service');
const { translate } = require('./_sqlite-ledger');
const fakeDb = require('./_fake-db');

/**
 * Runs the reporting queries against an isolated January ledger with two states.
 *
 * @param {import('node:test').TestContext} t - The current test.
 * @returns {{db: DatabaseSync, reads: string[]}} The fixture and its SQL read log.
 */
function reports(t) {
  const db = new DatabaseSync(':memory:');
  const reads = [];
  dashboard.clearCache();
  forgetRolls();
  t.after(() => { db.close(); dashboard.clearCache(); forgetRolls(); });
  t.mock.method(dashboard.clock, 'today', () => '2026-01-05');
  db.function('YEAR', value => Number(value.slice(0, 4)));
  db.function('MONTH', value => Number(value.slice(5, 7)));
  db.function('DAY', value => Number(value.slice(8, 10)));
  db.function('LEAST', { varargs: true }, (...values) => Math.min(...values));
  db.function('GREATEST', { varargs: true }, (...values) => Math.max(...values));
  db.exec(`
    CREATE TABLE dtm_rolls (id INTEGER, access_level TEXT);
    INSERT INTO dtm_rolls VALUES (6, 'front');
    CREATE TABLE dtm_user (id INTEGER PRIMARY KEY, roll_id INTEGER, is_deleted TEXT, mobileverification TEXT,
      emailverification TEXT, idverification TEXT, isgreenidverified TEXT, created_date TEXT);
    INSERT INTO dtm_user VALUES
      (1, 6, '0', '1','1','1','1','2025-09-01'), (2, 0, '0', '0','0','0','0','2025-10-05'),
      (3, 6, '0', '1','1','1','1','2026-01-02'), (4, 6, '1', '1','1','1','1','2026-01-01'),
      (5, 1, '0', '1','1','1','1','2026-01-01');
    CREATE TABLE dtm_dogs (id INTEGER PRIMARY KEY, userid INTEGER, draft INTEGER, isactive INTEGER,
      suspend TEXT, vaccinationdate TEXT, createddate TEXT);
    INSERT INTO dtm_dogs VALUES
      (1,1,0,1,'0','2026-01-04','2025-12-31 23:59:59'), (2,2,0,1,'0','2026-01-30','2026-01-01'),
      (3,3,0,1,'0','2026-01-31','2026-01-05 23:59:59'), (4,1,0,1,'1','2026-01-15','2026-01-06'),
      (5,4,0,1,'0','2026-01-25','2026-01-02 10:00:00'), (6,1,1,1,'0','2026-01-11','2026-01-02 10:00:00');
    CREATE TABLE dtm_spaces (id INTEGER PRIMARY KEY, name TEXT, state TEXT, isactive INTEGER,
      isdraft INTEGER, is_deleted TEXT, sunday TEXT, monday TEXT, tuesday TEXT, wednesday TEXT,
      thursday TEXT, friday TEXT, saturday TEXT, createddate TEXT);
    INSERT INTO dtm_spaces VALUES
      (7,'North','New South Wales',1,0,NULL,'1','0','0','0','0','0','0','2026-01-03 09:00:00'),
      (8,'South','VIC',1,0,NULL,'1','0','0','0','0','0','0','2025-12-30 09:00:00');
    CREATE TABLE dtm_calender (space_id INTEGER);
    INSERT INTO dtm_calender VALUES (7),(8);
    CREATE TABLE dtm_booking (id INTEGER PRIMARY KEY, booking_id TEXT, booking_date TEXT,
      booking_status TEXT, space_id INTEGER, space_name TEXT, payment_method TEXT, total_price NUMERIC,
      service_fee NUMERIC, sniffspace_fee NUMERIC, dog_fee NUMERIC, discount_id INTEGER, discount_liability TEXT,
      discountamout NUMERIC, discount_type TEXT, is_deleted INTEGER, booking_created_dt TEXT, paid_from_other NUMERIC);
    CREATE INDEX idx_booking_status_date ON dtm_booking (booking_status,booking_date);
    INSERT INTO dtm_booking VALUES
      (1,'101','2025-12-04','4',7,'North','1',6,1,1,0,0,NULL,0,'',0,'2025-12-03',6),
      (2,'102','2026-01-01','4',7,'North','1',21.5,1.5,3,0,9,'2',5,'coupon',0,'2025-12-29',16.5),
      (3,'103','2026-01-02','4',7,'North','0',11,1,2,1,0,NULL,0,'',NULL,'2025-12-28',11),
      (4,'104','2026-01-05','1',7,'North','2',6,1,1,0,0,NULL,0,'',0,'2026-01-02',0),
      (5,'105','2026-01-04','3',7,'North','0',6,1,1,0,0,NULL,0,'',0,'2026-01-01',6),
      (6,'106','2026-01-04','1',7,'North','1',6,1,1,0,0,NULL,0,'',0,'2025-12-20',6),
      (7,'107B','2026-01-05','1',7,'North','3',6,1,1,0,4,'1',6,'gift',0,'2026-01-02',0),
      (8,'108','2026-01-04','4',8,'South','2',5,0,1,0,0,NULL,0,'',0,'2026-01-03',0),
      (9,'109','2026-01-01','4',7,'North','1',40,3,5,0,0,NULL,0,'',1,'2026-01-05',40);
    CREATE TABLE dtm_transaction (id INTEGER PRIMARY KEY, userid INTEGER, booking_id TEXT,
      type TEXT, description TEXT, amount NUMERIC, is_paid TEXT, booking_date TEXT, user_time_zone TEXT, created_date TEXT);
    INSERT INTO dtm_transaction VALUES
      (1,1,'102','c','',12,'0','2025-12-31 13:00:00',NULL,NULL),
      (2,1,'103','c','',7,'0','2026-01-02 00:00:00',NULL,NULL),
      (3,2,'104','c','',5,'0','2026-01-04 00:00:00',NULL,NULL),
      (4,3,'105','c','',5,'0','2026-01-03 00:00:00',NULL,NULL),
      (5,3,'105','d','',5,'0',NULL,'660','2026-01-04 00:00:00');
    CREATE TABLE dtm_customer_withdraw_methods (id INTEGER PRIMARY KEY, userid INTEGER, is_default TEXT);
    INSERT INTO dtm_customer_withdraw_methods VALUES (1,2,'1'),(2,1,'0');
    CREATE TABLE dtm_dog_transaction (type TEXT, description TEXT, amount NUMERIC, created_date TEXT);
    INSERT INTO dtm_dog_transaction VALUES
      ('c','Credit by Sniffspace',2.5,'2025-12-31 13:00:00'),
      ('c','Sniffspace Credit - booking cancellation for ID 105',1.25,'2026-01-01 00:00:00'),
      ('c','Credit - booking cancellation for ID 105',5,'2026-01-01 00:00:00'),
      ('d','Credit by Sniffspace',1,'2026-01-02 00:00:00');
  `);
  t.mock.method(sequelize, 'query', async (sql, options = {}) => {
    assert.match(sql, /^\s*SELECT/i);
    reads.push(sql);
    const statement = translate(sql, options.replacements)
      .replaceAll('FORCE INDEX (idx_booking_status_date)', 'INDEXED BY idx_booking_status_date');
    return [db.prepare(statement).all(), []];
  });
  return { db, reads };
}

/**
 * Creates a signed-in admin using local model and sign-in stand-ins.
 *
 * @param {import('node:test').TestContext} t - The current test.
 * @returns {Promise<string>} The authorisation header for this test only.
 */
async function signedIn(t) {
  const fake = fakeDb.install({
    Roll: [{ id: 1, name: 'Administrator', access_level: 'all', access_type: 'all' }],
    User: [{ id: 1, firstname: 'Test', lastname: 'L***', email: 'x', roll_id: 1, active: '1',
      is_deleted: '0', is_2fa_enable: '0', emailverification: '1' }],
  });
  t.after(() => fake.restore());
  t.mock.method(laravel, 'checkEmailPassword', async email => ({ result: 'valid', user: { id: 1, email, lastname: 'Test' } }));
  const signIn = await request(app).post('/api/auth/sign-in').send({ email: 'local@t.example', password: 'pw' });
  return 'Bearer ' + signIn.body.data.token;
}

test('seven-day and quarter-to-date presets compare equal elapsed days across a year change and cap at quarter end', () => {
  for (const [period, today, start, prevStart, prevEnd] of [
    ['last_7_days', '2026-01-05', '2025-12-30', '2025-12-23', '2025-12-30'],
    ['this_quarter', '2026-01-05', '2026-01-01', '2025-10-01', '2025-10-06'],
    ['this_quarter', '2026-04-01', '2026-04-01', '2026-01-01', '2026-01-02'],
    ['this_quarter', '2026-06-30', '2026-04-01', '2026-01-01', '2026-04-01'],
  ]) {
    const range = dashboard.resolvePeriod({ period }, today);
    assert.deepEqual([range.from, range.toInclusive], [start, today]);
    assert.deepEqual(dashboard.previousPeriod(range), { from: prevStart, to: prevEnd });
    assert.ok(dashboard.filterOptions.periods.some(option => option.value === period));
  }
});

test('monthly reporting adds recorded processing fees, respects state and protects old income responses', async t => {
  reports(t);
  const token = await signedIn(t);
  const url = '/api/dashboard/income?year=2026&state=NSW';
  const legacy = await request(app).get(url).set('Authorization', token).expect(200);
  assert.equal(legacy.body.data.totals.processing_cents, undefined);
  const answer = await request(app).get(url + '&overview=1').set('Authorization', token).expect(200);
  assert.equal(answer.body.success, '1');
  const data = answer.body.data;
  assert.deepEqual(data.totals, { bookings: 2, commission_cents: 500, sales_cents: 3000, processing_cents: 250 });
  assert.equal(data.chart_months.length, 12);
  assert.equal(data.chart_months[0].processing_cents, 250);
  assert.equal(data.chart_months[1].processing_cents, 0);
  const period = await request(app).get('/api/dashboard/income?period=last_7_days&overview=1')
    .set('Authorization', token).expect(200);
  /* A short period is drawn a day at a time, so the chosen week shows its own days and not two whole months. */
  assert.equal(period.body.data.bucket, 'day');
  assert.deepEqual(period.body.data.chart_months.map(day => day.label),
    ['30 Dec', '31 Dec', '1 Jan', '2 Jan', '3 Jan', '4 Jan', '5 Jan']);
  assert.deepEqual(period.body.data.chart_months.map(day => day.processing_cents), [0, 0, 150, 100, 0, 0, 0]);
  assert.equal(period.body.data.totals.processing_cents, 250);
});

test('income follows the chosen period: days up to 31 days, months beyond, and the same totals as the money card', async t => {
  reports(t);
  for (const [to, bucket, rows] of [['2025-12-30', 'day', 30], ['2025-12-31', 'day', 31], ['2026-01-01', 'month', 2]]) {
    const answer = await dashboard.income({ period: 'custom', from: '2025-12-01', to, overview: true });
    assert.deepEqual([answer.bucket, answer.chart_months.length], [bucket, rows], to);
  }
  for (const state of [undefined, 'NSW', 'VIC']) {
    const filters = { period: 'this_month', state, overview: true };
    const [money, income] = [await dashboard.summary(filters), await dashboard.income(filters)];
    const { processing_cents: _processing, ...totals } = income.totals;
    assert.deepEqual(totals, money.tiles.money.current, String(state));
    assert.equal(income.chart_months.reduce((sum, row) => sum + row.sales_cents, 0), totals.sales_cents);
    assert.equal(income.scope_label, '01/01/2026 – 05/01/2026');
  }
  assert.equal((await dashboard.income({ year: 2026, overview: true })).bucket, 'month');
});

test('the dog and space cards count what was added in the chosen period, and spaces also follow the state', async t => {
  reports(t);
  const read = filters => dashboard.summary({ overview: true, ...filters });
  const month = await read({ period: 'this_month' });
  /* Dog 2 was added on the first day and dog 4 the day after the last one. Dog 5 belongs to a deleted account and
     dog 6 is a draft, so neither counts, as in the total. */
  assert.equal(month.tiles.dogs.added_in_period, 2);
  assert.equal(month.tiles.spaces.added_in_period, 1);
  const before = await read({ period: 'last_month' });
  assert.equal(before.tiles.dogs.added_in_period, 1);
  assert.equal(before.tiles.spaces.added_in_period, 1);
  assert.equal((await read({ period: 'last_7_days' })).tiles.spaces.added_in_period, 2, 'each period is counted afresh');
  assert.equal((await read({ period: 'this_month', state: 'VIC' })).tiles.spaces.added_in_period, 0);
  assert.equal(month.tiles.dogs.total, before.tiles.dogs.total, 'the running total does not depend on the period');
});

test('dashboard validates the opt-in and keeps the new reports behind the admin session', async t => {
  reports(t);
  const token = await signedIn(t);
  for (const route of ['/api/dashboard', '/api/dashboard/income']) {
    await request(app).get(route + '?overview=1').expect(401);
    for (const value of ['-1', '2', 'yes', '1&overview=1', '1&permissions=finance.view']) {
      await request(app).get(route + '?overview=' + value).set('Authorization', token).expect(400);
    }
  }
});

test('a bookings-only reader gets a ranked state list and a comparison without finance details', async t => {
  reports(t);
  const report = await dashboard.summary({ period: 'this_month', state: 'NSW', overview: true, permissions: ['bookings.view'] });
  assert.ok(report.overview);
  assert.equal(report.overview.flow, null);
  assert.equal(report.overview.bank, null);
  assert.equal(report.overview.bookings_change, 100);
  assert.deepEqual(report.overview.recent_bookings.map(row => row.id), [7, 4, 5, 2, 3]);
});

test('the client overview skips legacy rankings, status counts and the unused year selector', async t => {
  const { reads } = reports(t);
  const report = await dashboard.summary({ period: 'this_month', state: 'NSW', overview: true });
  assert.equal(report.tiles.money.current.bookings, 2);
  assert.equal(reads.filter(sql => sql.includes('FROM dtm_booking')).length, 2);
  assert.equal(report.top_spaces, null);
  assert.equal(report.booking_outcomes, null);
  const start = reads.length;
  const year = await dashboard.income({ year: 2026, overview: true, state: 'NSW' });
  assert.equal(reads.length - start, 1);
  assert.equal(year.chart_months.length, 12);
  assert.equal(year.totals.processing_cents, 250);
  assert.equal(year.year, 2026);
});

test('summary joins real period totals to five newest authorised bookings and unauthorised caches are isolated', async t => {
  const { reads } = reports(t);
  const token = await signedIn(t);
  const bank = { balance_cents: 9550, credits_cents: 750, refunds_cents: 10, admin_credits_cents: 20 };
  const bankRead = t.mock.method(queries, 'bank', async () => bank);
  const res = await request(app).get('/api/dashboard?state=nsw&period=this_quarter&overview=1')
    .set('Authorization', token).expect(200);
  assert.match(res.headers['cache-control'], /no-store/);
  assert.equal(res.body.success, '1');
  assert.deepEqual(res.body.data.errors, {});
  const { overview } = res.body.data;
  assert.equal(overview.users_change, 50);
  assert.equal(overview.bookings_change, null);
  assert.equal(overview.suspension_due, 2);
  assert.equal(overview.missing_bank_hosts, 1);
  assert.deepEqual(overview.bank, bank);
  assert.deepEqual(bankRead.mock.calls[0].arguments[0], { from: '2026-01-01', to: '2026-01-05' });
  assert.deepEqual(overview.flow, { sales_cents: 3000, bookings: 2, commission_cents: 500,
    processing_cents: 250, host_cents: 1900, stripe_cents: null, paypal_cents: null, net_cents: null });
  assert.deepEqual(overview.recent_bookings.map(row => row.id), [7, 4, 5, 2, 3]);
  assert.deepEqual(overview.recent_bookings[0], { id: 7, reference: '107B', space: 'North', state: 'NSW',
    amount_cents: 0, via: 'Nothing to pay', status: 'Confirmed' });
  assert.equal(overview.recent_bookings[3].amount_cents, 1650);
  assert.equal(overview.recent_bookings[3].via, 'Stripe');
  const queryCount = reads.length;
  const limited = await dashboard.summary({ state: 'NSW', period: 'this_quarter', overview: true, permissions: ['dashboard.view'] });
  assert.deepEqual([limited.overview.bank, limited.overview.missing_bank_hosts, limited.overview.flow, limited.overview.recent_bookings],
    [null, null, null, null]);
  assert.equal(bankRead.mock.callCount(), 1);
  assert.ok(reads.slice(queryCount).every(sql => !/dtm_transaction|booking_created_dt|host_cents/.test(sql)));
  assert.equal(limited.tiles.money.current.bookings, 2);
  const full = await dashboard.summary({ state: 'NSW', period: 'this_quarter', overview: true,
    permissions: ['dashboard.view', 'finance.view', 'bookings.view'] });
  assert.equal(full.cached, true);
  assert.deepEqual(full.overview, overview);
});

test('wallet-only earnings have no gateway costs and a bank timeout leaves other cards usable', async t => {
  reports(t);
  t.mock.method(queries, 'bank', async () => { throw new Error('maximum statement execution time'); });
  t.mock.method(console, 'error', () => {});
  const report = await dashboard.summary({ period: 'this_month', state: 'VIC', overview: true, permissions: ['finance.view'] });
  assert.deepEqual(Object.keys(report.errors), ['bank']);
  assert.equal(report.overview.bank, null);
  assert.equal(report.overview.recent_bookings, null);
  assert.equal(report.overview.flow.net_cents, 100);
  assert.equal(report.overview.flow.stripe_cents, 0);
  assert.equal(report.overview.flow.paypal_cents, 0);
  assert.equal(report.overview.users_change, 50);
  assert.equal(report.overview.bookings_change, null);
});

test('dashboard fees and net earnings require complete reconciled evidence from each gateway in scope', async t => {
  const { db } = reports(t);
  t.mock.method(sync, 'availability', async () => true);
  db.exec(`
    ALTER TABLE dtm_booking ADD COLUMN ss_provider TEXT;
    ALTER TABLE dtm_booking ADD COLUMN ss_sync_status TEXT;
    ALTER TABLE dtm_booking ADD COLUMN ss_paid_cents INTEGER;
    ALTER TABLE dtm_booking ADD COLUMN ss_net_cents INTEGER;
    ALTER TABLE dtm_booking ADD COLUMN ss_fee_cents INTEGER;
    UPDATE dtm_booking SET ss_provider = 'stripe', ss_sync_status = 'synced',
      ss_paid_cents = 1650, ss_fee_cents = 38, ss_net_cents = 1612 WHERE id = 2;
    UPDATE dtm_booking SET ss_provider = 'paypal', ss_sync_status = 'synced',
      ss_paid_cents = 1100, ss_fee_cents = 0, ss_net_cents = NULL WHERE id = 3;
  `);
  const scope = { period: 'this_month', state: 'NSW', overview: true, permissions: ['finance.view'] };
  const partial = await dashboard.summary(scope);
  assert.equal(partial.overview.flow.stripe_cents, 38);
  assert.equal(partial.overview.flow.paypal_cents, null);
  assert.equal(partial.overview.flow.net_cents, null);
  db.exec('UPDATE dtm_booking SET ss_fee_cents = 50, ss_net_cents = 1050 WHERE id = 3');
  dashboard.clearCache();
  const complete = await dashboard.summary(scope);
  assert.equal(complete.overview.flow.stripe_cents, 38);
  assert.equal(complete.overview.flow.paypal_cents, 50);
  assert.equal(complete.overview.flow.net_cents, 662);
  db.exec("UPDATE dtm_booking SET ss_sync_status = 'review' WHERE id = 2");
  dashboard.clearCache();
  const invalidated = await dashboard.summary(scope);
  assert.equal(invalidated.overview.flow.stripe_cents, null);
  assert.equal(invalidated.overview.flow.net_cents, null);
});

test('parallel readers share national scans across states while recent bookings and revenue stay local', async t => {
  const { reads } = reports(t);
  const filters = { overview: true, permissions: ['finance.view', 'bookings.view'], period: 'this_month' };
  const [nsw, vic, repeat] = await Promise.all([dashboard.summary({ ...filters, state: 'NSW' }),
    dashboard.summary({ ...filters, state: 'VIC' }), dashboard.summary({ ...filters, state: 'NSW' })]);
  assert.deepEqual(nsw.errors, {});
  assert.deepEqual(vic.errors, {});
  assert.deepEqual(nsw.overview.bank, { balance_cents: 675, credits_cents: 850, refunds_cents: 125, admin_credits_cents: 250 });
  assert.deepEqual(nsw.overview.bank, vic.overview.bank);
  assert.equal(repeat.cached, true);
  assert.deepEqual(repeat.overview, nsw.overview);
  assert.equal(vic.overview.flow.sales_cents, 500);
  assert.equal(nsw.overview.flow.sales_cents, 3000);
  assert.deepEqual(vic.overview.recent_bookings.map(row => row.id), [8]);
  await dashboard.summary({ ...filters, state: 'QLD' });
  for (const source of ['dtm_dog_transaction', 'dtm_transaction', 'dtm_dogs', 'dtm_user u']) {
    assert.equal(reads.filter(sql => sql.includes('FROM ' + source)).length, 1, source);
  }
  assert.equal(reads.filter(sql => sql.includes('booking_created_dt')).length, 3);
  assert.ok(reads.filter(sql => sql.includes('dtm_booking')).every(sql => sql.includes('MAX_EXECUTION_TIME')));
});

test('a later state request cannot extend the freshness of shared figures past the first snapshot', async t => {
  const { reads } = reports(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-05T05:00:00Z') });
  const options = { period: 'this_month', overview: true, permissions: ['finance.view'] };
  const first = await dashboard.summary({ ...options, state: 'NSW' });
  assert.deepEqual(first.errors, {});
  t.mock.timers.tick(110000);
  const second = await dashboard.summary({ ...options, state: 'VIC' });
  assert.equal(second.generated_at, first.generated_at);
  const wallets = () => reads.filter(sql => sql.includes('FROM dtm_dog_transaction')).length;
  assert.equal(wallets(), 1);
  t.mock.timers.tick(10001);
  const third = await dashboard.summary({ ...options, state: 'VIC' });
  assert.notEqual(third.generated_at, first.generated_at);
  assert.equal(wallets(), 2);
});

test('two distinct cold reports allow cache hits and joins but reject a third heavy query until settled', async t => {
  reports(t);
  const token = await signedIn(t);
  for (const [name, method, url] of [
    ['summary', 'recentBookings', '/api/dashboard'],
    ['income', 'incomeByMonth', '/api/dashboard/income'],
  ]) {
    const filters = { overview: true, permissions: ['bookings.view', 'finance.view'] };
    const warm = await dashboard[name]({ ...filters, state: 'NSW' });
    assert.ok(warm);
    const hold = Promise.withResolvers();
    const read = t.mock.method(queries, method, async () => { await hold.promise; return []; });
    const first = dashboard[name]({ ...filters, state: 'VIC' });
    const second = dashboard[name]({ ...filters, state: 'QLD' });
    const joined = dashboard[name]({ ...filters, state: 'VIC' });
    try {
      const hot = await dashboard[name]({ ...filters, state: 'NSW' });
      assert.equal(hot.cached, true);
      const response = await request(app).get(url + '?overview=1&state=WA').set('Authorization', token).timeout(2500);
      assert.equal(response.status, 429);
      assert.equal(response.headers['retry-after'], '2');
      assert.equal(response.body.type, 'overview_busy');
      assert.equal(read.mock.callCount(), 2);
    } finally {
      hold.resolve();
      const results = await Promise.all([first, second, joined]);
      assert.equal(results[2].cached, true);
    }
    assert.ok(await dashboard[name]({ ...filters, state: 'WA' }));
    read.mock.restore();
  }
});
