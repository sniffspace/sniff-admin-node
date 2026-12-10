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
    if (/FROM dtm_booking b LEFT JOIN dtm_booking_logs l/.test(s)) return [(db.links || []).filter((l) => String(l.code) === String(replacements.code))];
    if (s.startsWith("SELECT b.id, b.booking_id, b.booking_status, b.total_price")) return [(db.visits || []).filter((v) => String(v.booking_id) === String(replacements.code))];
    if (s.startsWith("SELECT id, type, amount, description, booking_id, created_date FROM dtm_transaction")) return [(db.hostRows || []).filter((r) => !replacements.keys || replacements.keys.map(String).includes(String(r.booking_id)))];
    if (s.startsWith("SELECT t.balance FROM dtm_transaction")) return [[{ balance: "100.00" }]];
    if (s.startsWith("INSERT INTO dtm_transaction")) return record("host"), [86, 1];
    if (s.startsWith("SELECT g.used_balance FROM dtm_gift_card")) return record("card_read"), [db.card ? [{ used_balance: db.card.used }] : []];
    if (s.startsWith("SELECT COALESCE(SUM(-h.used_amount), 0) AS restored FROM dtm_gift_history")) return [[{ restored: db.cardRestored || 0 }]];
    if (s.startsWith("SELECT g.id, g.used_balance, g.to_user_id")) return [db.card ? [{ id: db.card.id, used_balance: db.card.used, to_user_id: 700, coupen_code: "GIFT-1234" }] : []];
    if (s.startsWith("UPDATE dtm_gift_card SET used_balance")) return record("card_update"), [[], 1];
    if (s.startsWith("INSERT INTO dtm_gift_history")) return record("card_history"), [77, 1];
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

test("emails: the preview says who will be emailed, and whether sending is switched off", async () => {
  const r = await cancelOnly.preview(47062);
  assert.deepEqual(r.data.emails_to, ["guest", "host"]);
  assert.equal(r.data.emails_blocked, true, "a test run is always blocked");
  const m = mailDoors();
  try {
    assert.equal((await cancelOnly.preview(47062)).data.emails_blocked, false);
  } finally {
    m.restore();
  }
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
    assert.match(r.data.email_note, /switched off/);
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

/* ---------------- the amounts, by the app's own rule (owner, 8 December 2026: "fix it properly",
   "har case cover karna positive negative", "meko kahi bhi missmatch nhi chiayye") ---------------- */

/* Staging booking 12's money, on this file's booking: a $31.25 coupon the HOST carries; the guest
   paid $32.25; the host's completion credit was $25.00. */
const HOST_COUPON = (o = {}) => B({ booking_status: "4", total_price: "63.50", sub_total: "63.50", service_fee: "1.00", sniffspace_fee: "6.25",
  discount_type: "coupon", discount_id: 65, discountamout: 31.25, discount_liability: 2, discount_title: "HALFOFF", discount: "50", coupen_type: "2",
  paid_from_other: "32.25", ...o });
/* Staging booking 10's money: $25.00 of a $76.00 booking paid by gift card 8, $51.00 by card. */
const GIFT_PART = (o = {}) => B({ booking_status: "4", total_price: "76.00", sub_total: "76.00", service_fee: "1.00", sniffspace_fee: "15.00",
  discount_type: "giftcard", discount_id: 8, discountamout: 25, discount_liability: 0, discount_title: "ABCD-EFGH-1234", paid_from_other: "51.00", ...o });
const COMPLETED_CREDIT = (amount, code = "50047062") => ({ id: 70, type: "c", amount, description: `Booking id ${code} Completed`, booking_id: code });
const confirm = async (mode, body = {}) => {
  const quote = (await cancelOnly.preview(47062)).data.settlement_quotes[mode];
  db.statements = [];
  return cancelOnly.cancelBooking(47062, BODY({ automatic_credit: undefined, settlement_mode: mode, settlement_quote: quote, ...body }), ACTOR);
};

test("coupon the host carries: the guest gets back the $31.25 they paid less the fee, not $62.50", async () => {
  db.booking = HOST_COUPON();
  db.completedLogRow = 95859;
  const q = (await cancelOnly.preview(47062)).data.bookings[0];
  assert.equal(q.wallet_credit_cents, 3125);
  assert.equal(q.gift_card_cents, 0);
});

test("coupon the host carries: the host gives back the $25.00 they were paid, not 80% of $62.50 = $50.00", async () => {
  db.booking = HOST_COUPON();
  db.completedLogRow = 95859;
  db.hostRows = [COMPLETED_CREDIT("25.00")];
  assert.equal((await cancelOnly.preview(47062)).data.bookings[0].host_debit_cents, 2500);
  const r = await confirm("host_debit_guest_credit");
  assert.equal(r.status, "1", r.message);
  assert.equal(of("wallet")[0].values.amount, "31.25");
  assert.equal(of("host")[0].values.amount, "25.00");
  assert.equal(of("host")[0].values.type, "d");
  assert.equal(of("host")[0].values.balance, "75.00", "100.00 less 25.00");
});

test("coupon SniffSpace carries (liability 1): the guest gets what they paid less the fee, the host gives back their whole credit", async () => {
  db.booking = B({ booking_status: "4", total_price: "12.25", sub_total: "12.25", service_fee: "1.00", sniffspace_fee: "2.25", discount_type: "coupon",
    discount_id: 64, discountamout: 5.63, discount_liability: 1, paid_from_other: "6.62" });
  db.completedLogRow = 95860;
  db.hostRows = [COMPLETED_CREDIT("9.00")];
  const q = (await cancelOnly.preview(47062)).data.bookings[0];
  assert.deepEqual([q.wallet_credit_cents, q.host_debit_cents], [562, 900]);
});

test("an upcoming booking: the host has been paid nothing, so nothing is taken back - and the screen is told why", async () => {
  db.hostRows = [];
  const q = (await cancelOnly.preview(47062)).data.bookings[0];
  assert.equal(q.wallet_credit_cents, 2000);
  assert.equal(q.host_debit_cents, 0);
  assert.match(q.host_debit_note, /has not been paid for this booking yet/);
  const r = await confirm("host_debit_guest_credit");
  assert.equal(r.status, "1", r.message);
  assert.equal(of("host").length, 0, "no host row for money the host never had");
});

test("a host debit already taken is not taken again, and a part taken leaves only the rest", async () => {
  db.booking = HOST_COUPON();
  db.completedLogRow = 95859;
  db.hostRows = [COMPLETED_CREDIT("25.00"), { id: 71, type: "d", amount: "10.00", description: "Refund for booking ID 50047062", booking_id: "50047062" }];
  assert.equal((await cancelOnly.preview(47062)).data.bookings[0].host_debit_cents, 1500);
  db.hostRows.push({ id: 72, type: "d", amount: "15.00", description: "Refund for booking ID 50047062", booking_id: "50047062" });
  const q = (await cancelOnly.preview(47062)).data.bookings[0];
  assert.equal(q.host_debit_cents, 0);
  assert.match(q.host_debit_note, /already been recorded/);
});

test("a completion credit reversed in Finance is not taken back a second time", async () => {
  db.booking = HOST_COUPON();
  db.completedLogRow = 95859;
  db.hostRows = [COMPLETED_CREDIT("25.00"), { id: 73, type: "d", amount: "25.00", description: "Reversal of transaction #70. Paid twice", booking_id: "50047062" }];
  assert.equal((await cancelOnly.preview(47062)).data.bookings[0].host_debit_cents, 0);
});

test("gift card paid part: $25.00 goes back onto the card, $50.00 to the wallet - under the card's own lock", async () => {
  db.booking = GIFT_PART();
  db.completedLogRow = 95861;
  db.card = { id: 8, used: "25.00" };
  const q = (await cancelOnly.preview(47062)).data.bookings[0];
  assert.deepEqual([q.wallet_credit_cents, q.gift_card_cents], [5000, 2500]);
  const r = await confirm("guest_credit");
  assert.equal(r.status, "1", r.message);
  assert.equal(of("wallet")[0].values.amount, "50.00");
  assert.equal(of("card_update")[0].values.used, "0.00");
  assert.equal(of("card_history")[0].values.used, -25);
  assert.equal(of("card_history")[0].values.description, "47062", "the app's own put-back shape: the booking's row id");
  assert.ok(of("get_lock").some((x) => /giftcard:8/.test(JSON.stringify(x.values))), "the app's giftcard:<id> lock");
  assert.equal(r.data.bookings[0].gift_card_cents, 2500);
  assert.match(r.message, /gift card/i);
});

test("gift card paid it all: nothing to the wallet, the whole refund back onto the card", async () => {
  db.booking = GIFT_PART({ total_price: "18.75", sub_total: "18.75", service_fee: "0.00", sniffspace_fee: "3.75", discount_id: 5, discountamout: 18.75, paid_from_other: "0.00", payment_method: "2" });
  db.completedLogRow = 95862;
  db.card = { id: 5, used: "50.00" };
  const q = (await cancelOnly.preview(47062)).data.bookings[0];
  assert.deepEqual([q.wallet_credit_cents, q.gift_card_cents], [0, 1875]);
  assert.match(q.guest_credit_note, /goes back onto the gift card/);
  await confirm("guest_credit");
  assert.equal(of("wallet").length, 0, "a card's money never becomes spendable wallet money");
  assert.equal(of("card_update")[0].values.used, "31.25");
});

test("a gift card share already put back is not put back twice", async () => {
  db.booking = GIFT_PART();
  db.completedLogRow = 95861;
  db.card = { id: 8, used: "0.00" };
  db.cardRestored = 25;
  const q = (await cancelOnly.preview(47062)).data.bookings[0];
  assert.deepEqual([q.wallet_credit_cents, q.gift_card_cents], [5000, 0]);
  assert.match(q.gift_card_note, /already back on the card/);
  await confirm("guest_credit");
  assert.equal(of("card_update").length, 0);
});

test("a card showing less used than its share: only what it shows goes back, and the rest never slips into the wallet", async () => {
  db.booking = GIFT_PART();
  db.completedLogRow = 95861;
  db.card = { id: 8, used: "10.00" };
  const q = (await cancelOnly.preview(47062)).data.bookings[0];
  assert.deepEqual([q.wallet_credit_cents, q.gift_card_cents], [5000, 1000]);
  assert.match(q.gift_card_note, /shows only \$10\.00 used/);
});

test("a gift card that no longer exists: the settlement cannot be verified and nothing is written", async () => {
  db.booking = GIFT_PART();
  db.completedLogRow = 95861;
  db.card = null;
  const p = await cancelOnly.preview(47062);
  assert.equal(p.data.settlement_quotes.guest_credit, null);
  assert.match(p.data.bookings[0].guest_credit_note, /gift card .* no longer exists/);
  const r = await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
  assert.equal(r.code, 409);
  assert.equal(r.type, "settlement_unavailable");
  assert.equal(of("booking").length, 0);
  assert.equal(of("wallet").length, 0);
});

test("a free booking (payment method 3): nothing was paid, so nothing is credited", async () => {
  db.booking = B({ payment_method: "3", paid_from_other: "0.00" });
  const q = (await cancelOnly.preview(47062)).data.bookings[0];
  assert.equal(q.wallet_credit_cents, 0);
  assert.match(q.guest_credit_note, /Nothing was paid/);
});

test("the reviewed quote binds the gift card amount: a card that changed after the preview is refused", async () => {
  db.booking = GIFT_PART();
  db.completedLogRow = 95861;
  db.card = { id: 8, used: "25.00" };
  const quote = (await cancelOnly.preview(47062)).data.settlement_quotes.guest_credit;
  db.card = { id: 8, used: "5.00" };
  const r = await cancelOnly.cancelBooking(47062, BODY({ automatic_credit: undefined, settlement_mode: "guest_credit", settlement_quote: quote }), ACTOR);
  assert.equal(r.type, "settlement_changed");
  assert.equal(of("card_update").length, 0);
  assert.equal(of("booking").length, 0);
});

test("emails: a coupon booking's credit adds up for the guest - cost, less the fee, less the coupon, equals the credit", async () => {
  const m = mailDoors();
  try {
    db.booking = HOST_COUPON();
    db.completedLogRow = 95859;
    await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
    const guest = m.sent[0].html;
    assert.match(guest, /\$63\.50/);
    assert.match(guest, /Discount applied \(Coupon Code \(HALFOFF\)\)/);
    assert.match(guest, /-\$31\.25/);
    assert.match(guest, /Total credit/);
    assert.ok(!/\$62\.50/.test(guest), "never the pre-coupon figure");
  } finally {
    m.restore();
  }
});

test("emails: a gift card booking tells the guest the card's share goes back onto the card", async () => {
  const m = mailDoors();
  try {
    db.booking = GIFT_PART();
    db.completedLogRow = 95861;
    db.card = { id: 8, used: "25.00" };
    await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
    const guest = m.sent[0].html;
    assert.match(guest, /\$75\.00/, "the whole refund: $50.00 wallet + $25.00 card");
    assert.match(guest, /gift card worth \$25\.00/);
  } finally {
    m.restore();
  }
});

test("emails: when part was already credited, the guest is told exactly what this cancellation added - no breakdown that would not add up", async () => {
  const m = mailDoors();
  try {
    db.prior = "7.00";
    await cancelOnly.cancelBooking(47062, BODY(), ACTOR);
    const guest = m.sent[0].html;
    assert.doesNotMatch(guest, /Total credit/);
    assert.match(guest, /\$13\.00 to your Sniffspace wallet/);
  } finally {
    m.restore();
  }
});

/* ---------------- friends' bookings share one code (staging 50012B: completion credits $15 and $35) ---------------- */
const FRIEND_A = () => B({ id: 47063, booking_id: "50047062B", user_id: 702, ref_id: 47062, booking_status: "4", total_price: "19.75", sub_total: "19.75", sniffspace_fee: "3.75", paid_from_other: "19.75" });
const FRIEND_B = () => B({ id: 47064, booking_id: "50047062B", user_id: 703, ref_id: 47062, booking_status: "4", total_price: "44.75", sub_total: "44.75", sniffspace_fee: "8.75", paid_from_other: "44.75" });
const FRIEND_CREDIT = (id, amount) => ({ id, type: "c", amount, description: "Booking id 50047062B Completed", booking_id: "50047062B" });
const friendFamily = (credits) => {
  db.booking = B({ booking_status: "4" });
  db.friends = [FRIEND_A(), FRIEND_B()];
  db.visits = db.friends;
  db.links = [{ code: "50047062B", booking_row: 47063, action: null, metadata: null }, { code: "50047062B", booking_row: 47064, action: null, metadata: null }];
  db.hostRows = [COMPLETED_CREDIT("16.00"), ...credits];
};

test("friends sharing a code: each friend's host debit is that friend's own completion credit, not $0", async () => {
  friendFamily([FRIEND_CREDIT(71, "15.00"), FRIEND_CREDIT(72, "35.00")]);
  const r = await cancelOnly.preview(47062);
  assert.deepEqual(r.data.bookings.map((b) => [b.code, b.host_debit_cents]), [["50047062", 1600], ["50047062B", 1500], ["50047062B", 3500]]);
  assert.ok(r.data.settlement_quotes.host_debit_guest_credit, "the debit option stays open");
  const done = await confirm("host_debit_guest_credit");
  assert.equal(done.status, "1");
  assert.deepEqual(of("host").map((x) => x.values.amount), ["16.00", "15.00", "35.00"]);
});

test("friends sharing a code: a completion credit that cannot be matched to a visit asks for a person, never a quiet $0", async () => {
  friendFamily([FRIEND_CREDIT(71, "16.50"), FRIEND_CREDIT(72, "35.00")]);
  const r = await cancelOnly.preview(47062);
  const friend = r.data.bookings[1];
  assert.equal(friend.host_debit_cents, null);
  assert.match(friend.host_debit_note, /cannot be matched to this visit/);
  assert.equal(r.data.settlement_quotes.host_debit_guest_credit, null, "the host debit cannot be chosen");
  assert.ok(r.data.settlement_quotes.guest_credit, "the guest credit alone still can");
});
