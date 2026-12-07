// Cancel a booking and NOTHING else (owner, 27 November 2026: "booking cancel ka separate
// rakhte hai", "pehle booking cancel hogi then refund button aayega"). Live's own first two
// tables, from the procedure the owner supplied: dtm_booking to '3', and the booking's
// dtm_booking_log row to '3' - replacing a completed visit's '4' row, otherwise inserting one.
// No money row of any kind, and nothing sent. The database is a fake that records every
// statement and refuses anything the action should not run.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const log = require("../src/helpers/log.helper");
const cancelOnly = require("../src/modules/bookings/bookings.cancelonly");

const VISIT = new Date("2099-03-01T00:00:00.000Z");
const B = (o = {}) => ({
  id: 47062, booking_id: "50047062", booking_status: "1", booking_date: VISIT, checkin_time: "10:00 am", checkout_time: "12:00 pm",
  booking_time_zone: "+11:00", space_name: "Big Yard", space_id: 565, user_id: 700, space_owner_id: 501, guest_firstname: "Donna",
  total_price: "21.00", sub_total: "21.00", service_fee: "1.00", sniffspace_fee: "4.00", dog_fee: "0.00", payment_method: "1",
  paid_from_wallet: "0.00", paid_from_other: "21.00", discountamout: 0, discount_type: "", discount_id: 0, discount_liability: "",
  is_deleted: 0, ref_id: 0, ref_booking_id: 0, cancel_reason: null, cancel_by: null, cancel_userid: null, ...o,
});
const ACTOR = { id: 1, user: { id: 1, firstname: "Rohit", lastname: "A***" } };
const BODY = (o = {}) => ({ side: "guest", reason: "Yard flooded", automatic_credit: true, ...o });

let db;
const keepQuery = sequelize.query;
const keepTx = sequelize.transaction;
const keepActivity = log.writeActivity;

beforeEach(() => {
  db = { statements: [], booking: B(), friends: [], completedLogRow: null, lock: 1, updated: 1, activity: [], nextId: 500 };
  log.writeActivity = async (e) => db.activity.push(e);
  sequelize.transaction = async (work) => (work ? work({ fake: true }) : { commit: async () => {}, rollback: async () => {} });
  sequelize.query = async (sql, { replacements = {} } = {}) => {
    const s = String(sql).replace(/\s+/g, " ").trim();
    const record = (kind) => db.statements.push({ kind, sql: s, values: { ...replacements } });
    if (/^SELECT GET_LOCK/.test(s)) return record("get_lock"), [[{ got: db.lock }]];
    if (/^SELECT RELEASE_LOCK/.test(s)) return [[{}]];
    if (/FROM dtm_booking b WHERE b\.ref_id = :id/.test(s)) return [db.friends];
    if (/FROM dtm_booking b WHERE b\.id = :id/.test(s)) return [db.booking ? [db.booking] : []];
    if (/^UPDATE dtm_booking SET booking_status = '3'/.test(s)) return record("booking"), [[], db.updated];
    if (/FROM dtm_booking_log l WHERE l\.book_id = :id AND l\.booking_status = '4'/.test(s)) return [db.completedLogRow ? [{ id: db.completedLogRow }] : []];
    if (/^UPDATE dtm_booking_log SET booking_status = '3'/.test(s)) return record("log_update"), [[], 1];
    if (/^INSERT INTO dtm_booking_log /.test(s)) return record("log_insert"), [(db.nextId += 1), 1];
    if (s.startsWith("SELECT t.id, t.type, t.amount, t.description FROM dtm_dog_transaction")) return [db.prior ? [{ id: 88, amount: db.prior }] : []];
    if (s.startsWith("SELECT id, type, amount, description, booking_id, created_date FROM dtm_transaction")) return [[]];
    if (s.startsWith("SELECT metadata FROM dtm_booking_logs")) return [[]];
    if (s.startsWith("SELECT t.balance FROM dtm_dog_transaction")) return [[{ balance: "5.25" }]];
    if (s.startsWith("INSERT INTO dtm_dog_transaction")) return record("wallet"), [85, 1];
    if (/^INSERT INTO dtm_booking_logs/.test(s)) return record("activity_row"), [[], 1];
    throw new Error(`this action should not run: ${s.slice(0, 140)}`);
  };
});
afterEach(() => {
  sequelize.query = keepQuery;
  sequelize.transaction = keepTx;
  log.writeActivity = keepActivity;
});

const of = (kind) => db.statements.filter((x) => x.kind === kind);
const allSql = () => db.statements.map((x) => x.sql).join(" | ");

/* ---------------- what it would change ---------------- */

test("the preview quotes the guest wallet credit without writing", async () => {
  const r = await cancelOnly.preview(47062);
  assert.equal(r.status, "1");
  assert.equal(r.data.moves_money, true);
  assert.equal(r.data.sends_nothing, false);
  assert.equal(r.data.bookings.length, 1);
  assert.equal(r.data.bookings[0].code, "50047062");
  assert.equal(r.data.bookings[0].role, "main");
  assert.equal(r.data.bookings[0].log_row_action, "inserts_cancel_row");
  assert.deepEqual(db.statements, [], "a preview writes nothing");
});

test("the preview of a completed visit says its own log row would become the cancellation", async () => {
  db.booking = B({ booking_status: "4" });
  const r = await cancelOnly.preview(47062);
  assert.equal(r.data.bookings[0].log_row_action, "replaces_completed_row");
  assert.equal(r.data.bookings[0].completed, true);
});

test("an already cancelled or a missing booking is refused", async () => {
  db.booking = B({ booking_status: "3" });
  const done = await cancelOnly.preview(47062);
  assert.equal(done.code, 409);
  assert.equal(done.type, "already_cancelled");

  db.booking = null;
  assert.equal((await cancelOnly.preview(47062)).code, 404);

  db.booking = B({ is_deleted: 1 });
  assert.equal((await cancelOnly.preview(47062)).code, 404);
});

/* ---------------- the two tables, and only those ---------------- */

test("opting in appends guest credit and preserves host earnings and gift cards", async () => {
  const r = await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
  assert.equal(r.status, "1");
  assert.equal(r.data.moved_money, true);
  assert.match(r.message, /guest wallet credit/i);

  assert.equal(of("booking").length, 1, "dtm_booking to '3'");
  assert.equal(of("log_insert").length, 1, "a new dtm_booking_log '3' row");
  assert.equal(of("log_update").length, 0);

  const sql = allSql();
  assert.equal(of("wallet")[0].values.amount, "20.00");
  assert.ok(!/dtm_transaction/.test(sql), "the host's earnings are never touched");
  assert.ok(!/dtm_gift_card|dtm_gift_history/.test(sql), "no gift card is touched");
});

test("the booking row carries the reason, the admin and whose behalf it was", async () => {
  await cancelOnly.cancelBooking(47062, BODY({ side: "host", reason: "Host asked" }), ACTOR);
  const v = of("booking")[0].values;
  assert.equal(v.reason, "Host asked");
  assert.equal(v.adminId, 1);
  assert.equal(v.side, "host");
  assert.equal(v.id, 47062);
  assert.equal(v.expected, "1", "only a booking still in the status we read is changed");
});

test("the cancellation log references the wallet row", async () => {
  await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
  const v = of("log_insert")[0].values;
  assert.equal(v.total, "21.00", "the historical log stores the subtotal");
  assert.equal(v.transactionId, 85, "the log points to the guest credit");
});

test("a completed visit's '4' row BECOMES the cancellation instead of a new row (live's 1+3 / 1+4 rule)", async () => {
  db.booking = B({ booking_status: "4" });
  db.completedLogRow = 66;
  const r = await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
  assert.equal(r.status, "1");
  assert.equal(of("log_update").length, 1, "the '4' row is replaced");
  assert.equal(of("log_insert").length, 0, "no second row is added");
  assert.equal(r.data.bookings[0].replaced_completed_row, true);
  assert.equal(r.data.bookings[0].was, "4");
});

test("friends' bookings cancel with the parent, each with its own log row", async () => {
  db.friends = [B({ id: 47063, booking_id: "50047062B", user_id: 702, ref_id: 47062 })];
  const r = await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
  assert.equal(r.status, "1");
  assert.equal(of("booking").length, 2);
  assert.equal(of("log_insert").length, 2);
  assert.deepEqual(
    r.data.bookings.map((x) => x.code),
    ["50047062", "50047062B"],
  );
  assert.match(r.message, /^2 bookings are cancelled/);
});

/* ---------------- refusals ---------------- */

test("a booking that changed while the admin looked is refused, not overwritten", async () => {
  db.updated = 0;
  const r = await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
  assert.equal(r.status, "0");
  assert.equal(r.code, 409);
  assert.equal(r.type, "changed");
  assert.equal(db.activity.length, 0, "nothing is logged as done");
});

test("cancelling an already cancelled booking is refused", async () => {
  db.booking = B({ booking_status: "3" });
  const r = await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
  assert.equal(r.code, 409);
  assert.equal(r.type, "already_cancelled");
  assert.equal(of("booking").length, 0);
});

test("a side other than the guest or the host is refused before anything is read", async () => {
  const r = await cancelOnly.cancelBooking(47062, BODY({ side: "nobody" }), ACTOR);
  assert.equal(r.code, 400);
  assert.equal(of("booking").length, 0);
});

test("the app's own booking-family lock is taken, and a busy booking writes nothing", async () => {
  await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
  assert.equal(of("get_lock")[0].values.lockKey, "booking-family:47062");

  db.statements = [];
  db.lock = 0;
  const r = await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
  assert.equal(r.code, 409);
  assert.equal(r.type, "busy");
  assert.equal(of("booking").length, 0);
});

test("a friend's booking locks on the family's root, not on itself", async () => {
  db.booking = B({ id: 47063, booking_id: "50047062B", ref_id: 47062 });
  await cancelOnly.cancelBooking(47063, BODY(), ACTOR);
  assert.equal(of("get_lock")[0].values.lockKey, "booking-family:47062");
});

/* ---------------- what is written down ---------------- */

test("the activity log records the admin and guest credit", async () => {
  await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
  assert.equal(of("activity_row").length, 2, "a row for the guest and one for the host");
  assert.match(of("activity_row")[0].values.summary, /Guest wallet credit/);
  assert.equal(db.activity.length, 1);
  assert.match(db.activity[0].description, /cancelled #50047062 for the guest/);
  assert.equal(db.activity[0].newData.moved_money, true);
});

test("an existing cancellation credit prevents another ledger entry", async () => {
  db.prior = "20.00";
  const r = await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
  assert.equal(r.code, 200);
  assert.equal(of("log_insert")[0].values.transactionId, 88);
  assert.equal(of("wallet").length, 0);
});

test("a prior partial refund is deducted from the cancellation credit", async () => {
  db.prior = "7.00";
  assert.equal((await cancelOnly.preview(47062)).data.bookings[0].wallet_credit_cents, 1300);
  assert.equal((await cancelOnly.cancelBooking(47062, BODY(), ACTOR)).code, 200);
  assert.equal(of("wallet")[0].values.amount, "13.00");
});

for (const choice of [false, undefined]) {
  test('status-only cancellation when automatic credit is ' + choice, async () => {
    db.prior = "7.00";
    db.friends = [B({ id: 47063, booking_id: "50047062B", user_id: 702, ref_id: 47062 })];
    const result = await cancelOnly.cancelBooking(47062, BODY({ automatic_credit: choice }), ACTOR);
    assert.equal(result.code, 200);
    assert.equal(result.data.moved_money, false);
    assert.equal(of("wallet").length, 0);
    assert.equal(of("get_lock").length, 1);
    assert.equal(of("booking").length, 2);
    assert.ok(of("log_insert").every(row => row.values.transactionId === 0));
    assert.equal(db.activity[0].newData.automatic_credit, false);
  });
}

/* ---------------- the cancellation emails (owner, 7 December 2026: "email bhi jana chaiyye old myadmin ki tarah") ---------------- */

const guard = require("../src/services/send-guard.service");
const laravel = require("../src/services/laravel.service");
const { identity } = require("../src/services/identity.service");

/** Replaces the three doors a send goes through with fakes, so nothing can leave this process. */
const mailDoors = ({ blocked = false, send } = {}) => {
  const sent = [];
  const keep = { lookup: identity.lookup, send: laravel.sendEmail, blocked: guard.isBlocked };
  identity.lookup = async (ids) => ({ ok: true, byId: new Map(ids.map((i) => [Number(i), { lastname: `Surname${i}`, email: `p${i}@example.com` }])) });
  laravel.sendEmail = send || (async (msg) => (sent.push(msg), { sent: true }));
  guard.isBlocked = () => blocked;
  return { sent, restore: () => { identity.lookup = keep.lookup; laravel.sendEmail = keep.send; guard.isBlocked = keep.blocked; } };
};

test("emails: the preview says who will be emailed", async () => {
  const r = await cancelOnly.preview(47062);
  assert.deepEqual(r.data.emails_to, ["guest", "host"]);
});

test("emails: a cancellation emails the guest and the host only - as the old admin did - after the booking is cancelled", async () => {
  const m = mailDoors();
  try {
    const r = await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
    assert.equal(r.status, "1");
    assert.deepEqual(m.sent.map((x) => [x.to, x.subject]), [["p700@example.com", "Cancel Booking #50047062"], ["p501@example.com", "Cancel Booking #50047062"]]);
    assert.deepEqual(r.data.emails.map((e) => [e.recipient, e.sent]), [["guest", true], ["host", true]]);
    /* the wallet really was credited $20.00, so the guest reads that credit */
    assert.match(m.sent[0].html, /Total credit/);
    assert.match(m.sent[0].html, /\$20\.00/);
    assert.doesNotMatch(m.sent[1].html, /Total credit/, "the host is not told the guest's credit");
    assert.match(m.sent[1].html, /Donna Surname700/);
    assert.match(r.message, /emailed/i);
  } finally {
    m.restore();
  }
});

test("emails: with settlement None the guest is told of no credit", async () => {
  const m = mailDoors();
  try {
    const r = await cancelOnly.cancelBooking(47062, BODY({ automatic_credit: false }), ACTOR);
    assert.equal(r.status, "1");
    assert.equal(m.sent.length, 2);
    assert.doesNotMatch(m.sent[0].html, /Total credit|issued a credit/);
  } finally {
    m.restore();
  }
});

test("emails: while sending is switched off nothing reaches the mail service, and the answer says so", async () => {
  const m = mailDoors({ blocked: true, send: async () => { throw new Error("must not be called"); } });
  try {
    const r = await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
    assert.equal(r.status, "1");
    assert.ok(r.data.emails.every((e) => e.blocked === true && e.sent === false));
    assert.match(r.message, /not sent/i);
  } finally {
    m.restore();
  }
});

test("emails: a mail service that fails never undoes or fails the cancellation", async () => {
  const m = mailDoors({ send: async () => { throw new Error("socket hang up"); } });
  try {
    const r = await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
    assert.equal(r.status, "1");
    assert.equal(of("booking").length, 1);
    assert.ok(r.data.emails.every((e) => e.sent === false && e.reason));
  } finally {
    m.restore();
  }
});

test("emails: a refused cancellation emails nobody", async () => {
  const m = mailDoors();
  try {
    db.booking = B({ booking_status: "3" });
    const r = await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
    assert.equal(r.status, "0");
    assert.equal(m.sent.length, 0);
  } finally {
    m.restore();
  }
});

test("emails: friends' bookings cancelled with the parent each get their own two emails", async () => {
  const m = mailDoors();
  try {
    db.friends = [B({ id: 47063, booking_id: "50047063", user_id: 701, ref_id: 47062 })];
    const r = await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
    assert.equal(r.status, "1");
    assert.deepEqual(m.sent.map((x) => x.to), ["p700@example.com", "p501@example.com", "p701@example.com", "p501@example.com"]);
  } finally {
    m.restore();
  }
});
