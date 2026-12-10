// Crediting the host for a booking with NO refund to the guest (owner, 27 Nov 2026 -
// docs/ADMIN-MONEY-ACTIONS-CONCEPT.md shape 1, from the real requests on bookings
// 50044491 ($24.00) and 50046486 ($18.00, "deducting $1 service change and 20%
// sniffspace fees")). The database is a fake that records every statement; nothing is
// written anywhere and nothing is sent.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const log = require("../src/helpers/log.helper");
const hostCredit = require("../src/modules/bookings/bookings.hostcredit");

const VISIT = new Date("2026-09-24T16:00:00.000Z");
/* total 23.00 less the $1 guest fee and the $4 commission = the $18.00 of request J. */
const B = (o = {}) => ({
  id: 46486, booking_id: "50046486", booking_status: "4", booking_date: VISIT, booking_time_zone: "480", space_name: "Specialist dog training lab",
  space_id: 565, user_id: 700, space_owner_id: 6953, total_price: "23.00", sub_total: "23.00", service_fee: "1.00", sniffspace_fee: "4.00", dog_fee: "0.00",
  discountamout: 0, discount_type: "", discount_id: 0, discount_liability: "", is_deleted: 0, ...o,
});
const ACTOR = { id: 1, user: { id: 1, firstname: "Rohit", lastname: "A***" } };
const BODY = (o = {}) => ({ amount_cents: 1800, description: "Cancellation credit for booking #50046486", last_row_id: 44331, note: "", ...o });

let db;
const keepQuery = sequelize.query;
const keepTx = sequelize.transaction;
const keepActivity = log.writeActivity;

beforeEach(() => {
  db = { statements: [], booking: B(), hostBalance: "5448.00", lastRowId: 44331, existingCredit: null, lock: 1, activity: [], nextId: 44331 };
  log.writeActivity = async (entry) => {
    db.activity.push(entry);
  };
  sequelize.transaction = async (work) => (work ? work({ fake: true }) : { commit: async () => {}, rollback: async () => {} });
  sequelize.query = async (sql, { replacements = {} } = {}) => {
    const s = String(sql).replace(/\s+/g, " ").trim();
    const record = (kind) => db.statements.push({ kind, sql: s, values: { ...replacements } });
    if (/^SELECT GET_LOCK/.test(s)) return record("get_lock"), [[{ got: db.lock }]];
    if (/^SELECT RELEASE_LOCK/.test(s)) return [[{}]];
    if (/FROM dtm_booking b WHERE b\.id = :id/.test(s)) return [db.booking ? [db.booking] : []];
    if (/FROM dtm_transaction t WHERE t\.booking_id = :code AND t\.userid = :hostId AND t\.type = 'c'/.test(s)) {
      return record("credit_lookup"), [db.existingCredit ? [db.existingCredit] : []];
    }
    if (/FROM dtm_transaction t WHERE t\.userid = :hostId ORDER BY t\.id DESC LIMIT 1 FOR UPDATE/.test(s)) {
      return record("balance_locked"), [[{ id: db.lastRowId, balance: db.hostBalance }]];
    }
    if (/FROM dtm_transaction t WHERE t\.userid = :hostId ORDER BY t\.id DESC LIMIT 1/.test(s)) return [[{ id: db.lastRowId, balance: db.hostBalance }]];
    if (/^INSERT INTO dtm_transaction/.test(s)) return record("host_row"), [(db.nextId += 1), 1];
    if (/^INSERT INTO dtm_booking_logs/.test(s)) return record("activity_row"), [[], 1];
    if (/FROM dtm_booking b LEFT JOIN dtm_booking_logs l/.test(s)) return [(db.links || []).filter((l) => String(l.code) === String(replacements.code))];
    if (s.startsWith("SELECT b.id, b.booking_id, b.booking_status, b.total_price")) return [(db.visits || []).filter((v) => String(v.booking_id) === String(replacements.code))];
    if (s.startsWith("SELECT id, type, amount, description, booking_id, created_date FROM dtm_transaction")) return [(db.hostRows || []).filter((r) => !replacements.keys || replacements.keys.map(String).includes(String(r.booking_id)))];
    if (s.startsWith("SELECT t.id, t.type, t.amount, t.description FROM dtm_dog_transaction")) return [[]];
    if (s.startsWith("SELECT metadata FROM dtm_booking_logs")) return [[]];
    throw new Error(`unexpected SQL in this test: ${s.slice(0, 140)}`);
  };
});
afterEach(() => {
  sequelize.query = keepQuery;
  sequelize.transaction = keepTx;
  log.writeActivity = keepActivity;
});

const of = (kind) => db.statements.filter((x) => x.kind === kind);
const hostRow = () => of("host_row")[0].values;

/* ---------------- what it would do ---------------- */

test("the preview proposes the app's own host share and offers live's two wordings with the number filled in", async () => {
  const r = await hostCredit.preview(46486);
  assert.equal(r.status, "1");
  assert.equal(r.data.amount.proposed_cents, 1800, "request J: $23.00 less the $1 fee and the $4.00 commission - not 80% of $23.00 ($18.40)");
  assert.equal(r.data.amount.share_cents, 1800);
  assert.equal(r.data.amount.held_cents, 0);
  assert.equal(r.data.amount.max_cents, 2300, "the booking's total is the ceiling");
  assert.equal(r.data.host.id, 6953);
  assert.equal(r.data.host.balance_cents, 544800);
  assert.equal(r.data.host.last_row_id, 44331);
  assert.equal(r.data.already_credited, null);
  assert.equal(r.data.guest_untouched, true);
  assert.equal(r.data.sends_nothing, true);
  assert.deepEqual(
    r.data.descriptions.map((d) => d.text),
    ["Cancellation credit for booking #50046486", "Credit for booking #50046486"],
    "suggested ledger descriptions, newest first",
  );
});

test("new host credit descriptions use Australian spelling and keep the booking number", () => {
  assert.deepEqual(hostCredit.DESCRIPTIONS.map(d => d.text("50044491")), [
    "Cancellation credit for booking #50044491", "Credit for booking #50044491",
  ]);
});

test("the preview shows a credit that is already there", async () => {
  db.existingCredit = { id: 44332, amount: "24.00", description: "Amount credited for the Booking id 50046486 ", created_date: "2026-09-30 01:10:02" };
  const r = await hostCredit.preview(46486);
  assert.equal(r.status, "1");
  assert.equal(r.data.already_credited.row_id, 44332);
  assert.equal(r.data.already_credited.amount_cents, 2400);
});

/* ---------------- the one row it writes ---------------- */

test("one credit row for the host, unpaid, and NOTHING for the guest or the booking", async () => {
  const r = await hostCredit.credit(46486, BODY(), ACTOR);
  assert.equal(r.status, "1");
  assert.equal(r.data.amount_cents, 1800);

  assert.equal(of("host_row").length, 1, "exactly one dtm_transaction row");
  const row = hostRow();
  assert.equal(row.hostId, 6953);
  assert.equal(row.code, "50046486");
  assert.equal(row.amount, "18.00");
  assert.equal(row.description, "Cancellation credit for booking #50046486");
  assert.equal(row.zone, "480");
  assert.equal(row.bookingDate, VISIT, "booking_date is the visit day, as live writes it");
  assert.match(of("host_row")[0].sql, /type, description, amount, liablities_amount, balance, is_paid/, "the live column list, misspelling and all");
  assert.match(of("host_row")[0].sql, /'c', :description, :amount, 0, :balance, '0'/, "a credit, no liability, unpaid so it joins the next payout");

  /* The guest side and the booking itself must not be touched at all. */
  const sql = db.statements.map((x) => x.sql).join(" | ");
  assert.ok(!/dtm_dog_transaction/.test(sql), "the guest's wallet is never touched");
  assert.ok(!/UPDATE dtm_booking /.test(sql), "the booking's status is never changed");
  assert.ok(!/dtm_booking_log /.test(sql), "the booking's status log is never changed");
  assert.ok(!/dtm_gift_card/.test(sql), "no gift card is touched");
});

test("the balance is computed from the host's newest row, never taken from the caller", async () => {
  db.hostBalance = "5448.00";
  await hostCredit.credit(46486, BODY({ amount_cents: 1800 }), ACTOR);
  assert.equal(hostRow().balance, "5466.00", "5448.00 + 18.00, the figure live's own row carried");
  assert.equal(of("balance_locked").length, 1, "read under FOR UPDATE so a payout cannot overtake it");
  assert.match(of("balance_locked")[0].sql, /FOR UPDATE/);
});

test("a host with no earnings yet starts from zero", async () => {
  db.hostBalance = null;
  db.lastRowId = 0;
  await hostCredit.credit(46486, BODY({ last_row_id: 0 }), ACTOR);
  assert.equal(hostRow().balance, "18.00");
});

test("the lock is the app's own wallet:host:<id> name", async () => {
  await hostCredit.credit(46486, BODY(), ACTOR);
  assert.equal(of("get_lock")[0].values.lockKey, "wallet:host:6953");
});

test("the activity log records who, how much and the wording used", async () => {
  await hostCredit.credit(46486, BODY(), ACTOR);
  assert.equal(of("activity_row").length, 1, "a row on the booking's own timeline");
  assert.match(of("activity_row")[0].sql, /'system', 'HOST_CREDITED'/, "recorded as an admin action, not the guest's or the host's own");
  assert.equal(Number(of("activity_row")[0].values.userId), 6953, "the host's timeline, not the guest's");
  assert.equal(db.activity.length, 1);
  assert.match(db.activity[0].description, /credited \$18\.00 to host 6953 for booking #50046486, with no refund to the guest/);
  assert.equal(db.activity[0].newData.description, "Cancellation credit for booking #50046486");
});

/* ---------------- never twice ---------------- */

test("a second credit for the same booking is refused and writes nothing", async () => {
  db.existingCredit = { id: 44332, amount: "24.00", description: "Amount credited for the Booking id 50046486 ", created_date: "2026-09-30 01:10:02" };
  const r = await hostCredit.credit(46486, BODY(), ACTOR);
  assert.equal(r.status, "0");
  assert.equal(r.code, 409);
  assert.equal(r.type, "already_credited");
  assert.match(r.message, /already been credited \$24\.00/);
  assert.equal(of("host_row").length, 0, "nothing written");
  assert.equal(db.activity.length, 0, "and nothing logged as done");
});

test("the completion cron's own credit does not count as an admin credit", async () => {
  /* The lookup must exclude "Booking id <code> Completed" - otherwise every completed booking blocks. */
  const r = await hostCredit.credit(46486, BODY(), ACTOR);
  assert.equal(r.status, "1");
  assert.equal(of("credit_lookup")[0].values.completion, "Booking id 50046486 Completed");
  assert.match(of("credit_lookup")[0].sql, /t\.description <> :completion/);
});

/* ---------------- the boundaries ---------------- */

test("the credit cannot be more than the booking's total, and may be exactly it", async () => {
  const over = await hostCredit.credit(46486, BODY({ amount_cents: 2301 }), ACTOR);
  assert.equal(over.status, "0");
  assert.equal(over.code, 400);
  assert.equal(over.type, "amount_too_large");
  assert.match(over.message, /more than the booking's total of \$23\.00/);
  assert.equal(of("host_row").length, 0);

  const exact = await hostCredit.credit(46486, BODY({ amount_cents: 2300 }), ACTOR);
  assert.equal(exact.status, "1", "exactly the total is allowed");
  assert.equal(hostRow().amount, "23.00");
});

test("a description is required and is capped at the column's 255 characters", async () => {
  const blank = await hostCredit.credit(46486, BODY({ description: "   " }), ACTOR);
  assert.equal(blank.code, 400);
  assert.equal(blank.type, "description_required");

  const long = await hostCredit.credit(46486, BODY({ description: "x".repeat(256) }), ACTOR);
  assert.equal(long.code, 400);
  assert.equal(long.type, "description_too_long");

  const edge = await hostCredit.credit(46486, BODY({ description: "x".repeat(255) }), ACTOR);
  assert.equal(edge.status, "1", "255 characters is accepted");
  assert.equal(of("host_row").length, 1);
});

test("the admin's own words are written exactly, including several lines", async () => {
  const typed = "Refund for Space Booking ID 50046486\n(Excluding $1 Guest Service Free)\n";
  await hostCredit.credit(46486, BODY({ description: typed }), ACTOR);
  assert.equal(hostRow().description, typed, "a dictated or multi-line wording is kept as typed");
});

test("if the host's earnings moved since the admin looked, nothing is written", async () => {
  const r = await hostCredit.credit(46486, BODY({ last_row_id: 44300 }), ACTOR);
  assert.equal(r.status, "0");
  assert.equal(r.code, 409);
  assert.equal(r.type, "changed");
  assert.equal(of("host_row").length, 0);
});

test("a booking with no host, a missing booking and a deleted booking are all refused", async () => {
  db.booking = B({ space_owner_id: 0 });
  const noHost = await hostCredit.credit(46486, BODY(), ACTOR);
  assert.equal(noHost.code, 409);
  assert.equal(noHost.type, "no_host");

  db.booking = null;
  const missing = await hostCredit.credit(46486, BODY(), ACTOR);
  assert.equal(missing.code, 404);
  assert.equal(missing.type, "not_found");

  db.booking = B({ is_deleted: 1 });
  const deleted = await hostCredit.credit(46486, BODY(), ACTOR);
  assert.equal(deleted.code, 404);
  assert.equal(deleted.type, "not_found");

  assert.equal(of("host_row").length, 0);
});

test("when the lock cannot be had, the answer is busy and nothing is written", async () => {
  db.lock = 0;
  const r = await hostCredit.credit(46486, BODY(), ACTOR);
  assert.equal(r.status, "0");
  assert.equal(r.code, 409);
  assert.equal(r.type, "busy");
  assert.equal(of("host_row").length, 0);
});

/* ---------------- the proposal is the host's share less what the host already holds for the visit
   (owner, 8 December 2026: "refund booking and creadit the host uske bhi", no double anything) ---------------- */

test("a completed visit whose host was already paid its share: nothing more is proposed, and the screen is told why", async () => {
  db.hostRows = [{ id: 44000, type: "c", amount: "18.00", description: "Booking id 50046486 Completed", booking_id: "50046486" }];
  const r = await hostCredit.preview(46486);
  assert.equal(r.data.amount.share_cents, 1800);
  assert.equal(r.data.amount.held_cents, 1800);
  assert.equal(r.data.amount.proposed_cents, 0);
});

test("a visit whose completion credit was taken back by a refund: the share is proposed again", async () => {
  db.hostRows = [
    { id: 44000, type: "c", amount: "18.00", description: "Booking id 50046486 Completed", booking_id: "50046486" },
    { id: 44001, type: "d", amount: "18.00", description: "Refund for booking ID 50046486", booking_id: "50046486" },
  ];
  const r = await hostCredit.preview(46486);
  assert.equal(r.data.amount.held_cents, 0);
  assert.equal(r.data.amount.proposed_cents, 1800);
});

test("a coupon the host carries comes off the proposal, as it came off the host's completion credit", async () => {
  db.booking = B({ total_price: "63.50", sub_total: "63.50", sniffspace_fee: "6.25", discount_type: "coupon", discount_id: 65, discountamout: 31.25, discount_liability: "2" });
  const r = await hostCredit.preview(46486);
  assert.equal(r.data.amount.proposed_cents, 2500);
});

test("the admin may still type another amount: the proposal is a starting point, the total is the ceiling", async () => {
  db.hostRows = [{ id: 44000, type: "c", amount: "18.00", description: "Booking id 50046486 Completed", booking_id: "50046486" }];
  const r = await hostCredit.credit(46486, BODY({ amount_cents: 500 }), ACTOR);
  assert.equal(r.status, "1");
  assert.equal(hostRow().amount, "5.00");
});

/* ---------------- friends' bookings share one code: the completion credit is placed by its amount ---------------- */
const shareCode = (credits) => {
  db.booking = B({ booking_id: "50046486B" });
  db.visits = [db.booking, B({ id: 46487, booking_id: "50046486B", total_price: "14.00", sub_total: "14.00", sniffspace_fee: "4.00" })];
  db.links = [{ code: "50046486B", booking_row: 46486, action: null, metadata: null }, { code: "50046486B", booking_row: 46487, action: null, metadata: null }];
  db.hostRows = credits.map(([id, amount]) => ({ id, type: "c", amount, description: "Booking id 50046486B Completed", booking_id: "50046486B" }));
};

test("a friend's visit whose host was already paid its share under the shared code: nothing more is proposed", async () => {
  shareCode([[44000, "18.00"], [44001, "9.00"]]);
  const r = await hostCredit.preview(46486);
  assert.equal(r.data.amount.share_cents, 1800);
  assert.equal(r.data.amount.held_cents, 1800, "the $18.00 credit is this visit's; the $9.00 one is the other friend's");
  assert.equal(r.data.amount.proposed_cents, 0);
  assert.equal(r.data.amount.held_unclear, false);
});

test("a friend's visit whose completion credit cannot be told apart: no credit is proposed, and the screen is told why", async () => {
  shareCode([[44000, "18.50"], [44001, "9.00"]]);
  const r = await hostCredit.preview(46486);
  assert.equal(r.data.amount.held_unclear, true);
  assert.equal(r.data.amount.proposed_cents, 0, "never the whole share again when the host may already hold it");
});
