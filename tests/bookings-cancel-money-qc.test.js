// The money rows an admin cancellation writes (owner, 26 Nov 2026 - live's manual process,
// "is logic pr banao"): the booking goes to 3, its dtm_booking_log row (a new '3', or the
// completed visit's '4' turned into '3'), the guest's refund as a SniffBank credit in
// dtm_dog_transaction ('c', the refund less the $1 fee, balance + refund), and the host's row in
// dtm_transaction by the app's rules. No email, SMS or push. The database is a fake that records
// every statement; nothing is written anywhere.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const cancellation = require("../src/modules/bookings/bookings.cancel");
const refunds = require("../src/modules/bookings/bookings.refunds");

const FUTURE = new Date("2099-03-01T00:00:00.000Z");
const PAST = new Date("2020-03-01T00:00:00.000Z");
const B = (o = {}) => ({
  id: 47062, booking_id: "50047062", booking_status: "1", booking_date: FUTURE, checkin_time: "10:00 am", booking_time_zone: "+11:00", space_name: "Big Yard",
  space_id: 565, user_id: 700, space_owner_id: 501, total_price: "21.00", sub_total: "21.00", service_fee: "1.00", sniffspace_fee: "4.00", dog_fee: "0.00",
  payment_method: "1", paid_from_wallet: "0.00", paid_from_other: "21.00", discountamout: 0, discount_type: "", discount_id: 0, discount_liability: "",
  is_deleted: 0, cancel_reason: null, cancel_by: null, cancel_userid: null, ...o,
});
const ACTOR = { id: 1, user: { id: 1, firstname: "Rohit", lastname: "A***" } };
const BODY = { side: "guest", reason: "Yard flooded", host_change: true };

let db;
const keep = sequelize.query;
beforeEach(() => {
  db = { statements: [], guestBalance: "5.00", hostBalance: "40.00", completedLogRow: 66, giftCard: null, nextId: 9000 };
  sequelize.query = async (sql, { replacements = {} } = {}) => {
    const s = String(sql).replace(/\s+/g, " ").trim();
    const record = (kind) => db.statements.push({ kind, sql: s, values: { ...replacements } });
    if (/^UPDATE dtm_booking SET booking_status = '3'/.test(s)) return record("booking"), [[], 1];
    if (/FROM dtm_dog_transaction t WHERE t\.userid = :userId ORDER BY t\.id DESC LIMIT 1 FOR UPDATE/.test(s)) return [db.guestBalance === null ? [] : [{ balance: db.guestBalance }]];
    if (/^INSERT INTO dtm_dog_transaction/.test(s)) return record("wallet"), [(db.nextId += 1), 1];
    if (/FROM dtm_transaction t WHERE t\.userid = :hostId ORDER BY t\.id DESC LIMIT 1 FOR UPDATE/.test(s)) return [[{ balance: db.hostBalance }]];
    if (/^INSERT INTO dtm_transaction/.test(s)) return record("host"), [(db.nextId += 1), 1];
    if (/FROM dtm_gift_card g WHERE g\.id = :giftId FOR UPDATE/.test(s)) return [db.giftCard ? [db.giftCard] : []];
    if (/^UPDATE dtm_gift_card/.test(s)) return record("gift_card"), [[], 1];
    if (/^INSERT INTO dtm_gift_history/.test(s)) return record("gift_history"), [(db.nextId += 1), 1];
    if (/FROM dtm_booking_log l WHERE l\.book_id = :id AND l\.booking_status = '4'/.test(s)) return [db.completedLogRow ? [{ id: db.completedLogRow }] : []];
    if (/^UPDATE dtm_booking_log SET booking_status = '3'/.test(s)) return record("log_update"), [[], 1];
    if (/^INSERT INTO dtm_booking_log /.test(s)) return record("log_insert"), [(db.nextId += 1), 1];
    if (/^INSERT INTO dtm_booking_logs/.test(s)) return record("activity"), [[], 1];
    if (/^UPDATE dtm_booking_log SET transaction_id/.test(s)) return record("log_link"), [[], 1];
    throw new Error(`unexpected SQL in this test: ${s.slice(0, 120)}`);
  };
});
afterEach(() => {
  sequelize.query = keep;
});

const of = (kind) => db.statements.filter((x) => x.kind === kind);
const apply = (b, side, { refundCents, credit = 0, body = {} } = {}) => {
  const decision = cancellation.decide(b, side, new Map(), credit);
  return cancellation.applyCancellation({
    booking: b,
    decision,
    refundCents: refundCents === undefined ? decision.refund.rule_cents : refundCents,
    body: { ...BODY, side, ...body },
    actor: ACTOR,
    adminName: "Rohit Admin",
    cancelUserInfo: "{}",
    transaction: "tx",
  });
};

test("guest side, more than 3 hours ahead: the refund is a SniffBank credit - live's row, balance + refund - and the cancel row points at it", async () => {
  const done = await apply(B(), "guest");
  assert.equal(done.credited, 2000);
  const [wallet] = of("wallet");
  assert.deepEqual(
    [wallet.values.userId, wallet.values.bookingId, wallet.values.type, wallet.values.description, wallet.values.amount, wallet.values.balance, wallet.values.zone],
    [700, 50047062, "c", "Credit - booking cancellation for ID 50047062", "20.00", "25.00", "+11:00"],
  );
  const [logRow] = of("log_insert");
  assert.equal(logRow.values.total, "20.00");
  assert.equal(logRow.values.transactionId, done.walletRow, "the cancel row is linked to the credit, so the booking page reads it as credited");
  const notes = of("activity").map((a) => a.values.action);
  assert.ok(notes.includes("CANCEL") && notes.includes("REFUND_SENT"));
  const sent = of("activity").find((a) => a.values.action === "REFUND_SENT");
  assert.equal(JSON.parse(sent.values.metadata).method, "credit");
  assert.equal(of("host").length, 0, "a visit that has not happened was never paid to the host: nothing to take back");
});

test("the admin's own amount (manual entry) is what is credited, not the rule's", async () => {
  const done = await apply(B(), "guest", { refundCents: 1250 });
  assert.equal(done.credited, 1250);
  assert.equal(of("wallet")[0].values.amount, "12.50");
  assert.equal(of("wallet")[0].values.balance, "17.50");
});

test("a refund of $0 writes no SniffBank row and links nothing", async () => {
  const done = await apply(B(), "guest", { refundCents: 0 });
  assert.equal(done.credited, 0);
  assert.equal(done.walletRow, null);
  assert.equal(of("wallet").length, 0);
  assert.equal(of("log_insert")[0].values.total, "0.00");
  assert.equal(of("log_insert")[0].values.transactionId, 0);
  assert.ok(!of("activity").some((a) => a.values.action === "REFUND_SENT"));
});

test("a gift card's share goes back onto the card; only the rest is credited to SniffBank", async () => {
  db.giftCard = { id: 80, used_balance: "24.00", to_user_id: 700 };
  const b = B({ total_price: "26.00", sub_total: "26.00", payment_method: "0", paid_from_other: "0.00", discount_type: "gift", discount_id: 80, discountamout: 24 });
  const done = await apply(b, "guest");
  assert.equal(done.giftRestored, 2400);
  assert.equal(done.credited, 100);
  assert.equal(of("gift_card")[0].values.used, "0.00");
  assert.equal(of("wallet")[0].values.amount, "1.00");
});

test("a completed visit cancelled for the host: the '4' log row becomes '3', the guest is credited, the host's earnings are taken back", async () => {
  const b = B({ booking_status: "4", booking_date: PAST });
  const done = await apply(b, "host", { credit: 1600 });
  assert.equal(done.credited, 2000);
  const [update] = of("log_update");
  assert.equal(update.values.logId, 66);
  assert.equal(update.values.total, "20.00");
  assert.equal(update.values.transactionId, done.walletRow);
  assert.equal(of("log_insert").length, 0, "the visit keeps two log rows (1 and 3), as live's manual process does");
  const [host] = of("host");
  assert.deepEqual([host.values.type, host.values.amount, host.values.balance, host.values.description], ["d", "16.00", "24.00", "Sniffspace - Debit for Booking id 50047062 cancellation"]);
});

test("cancelled for the guest inside 3 hours: nothing back for the guest, and the host is paid as if the visit went ahead", async () => {
  const done = await apply(B({ booking_date: PAST }), "guest");
  assert.equal(done.credited, 0);
  assert.equal(of("wallet").length, 0);
  const [host] = of("host");
  assert.deepEqual([host.values.type, host.values.amount, host.values.balance], ["c", "16.00", "56.00"]);
  assert.match(host.sql, /is_paid/);
  assert.equal(host.values.zone, "+11:00", "the booking's own time zone, as the manual process says");
});

test("the admin can leave the host untouched (host change off)", async () => {
  await apply(B({ booking_date: PAST }), "guest", { body: { host_change: false } });
  assert.equal(of("host").length, 0);
});

test("a guest with no SniffBank history yet starts at the refund", async () => {
  db.guestBalance = null;
  await apply(B(), "guest");
  assert.equal(of("wallet")[0].values.balance, "20.00");
});

test("Mark as sent (an older refund recorded 'to send') still writes exactly live's two rows through the same writer", async () => {
  const rows = [];
  const credit = await refunds.creditGuestWallet({ booking: B(), amountCents: 3000, transaction: "tx" });
  rows.push(...of("wallet"));
  assert.equal(credit.balanceCents, 3500);
  assert.deepEqual([rows[0].values.type, rows[0].values.description, rows[0].values.amount, rows[0].values.balance], ["c", "Credit - booking cancellation for ID 50047062", "30.00", "35.00"]);
});
