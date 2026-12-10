// Recording the money for an ALREADY cancelled booking (owner, 27 November 2026: "two refunds
// ke hone chaiyye ... guest ko kitna or host ko kitna, chahe koi bhi behalf pr ho, warna
// transaction me mismatch aayega", "credit or debit way me"). Two ledgers, each side its own
// amount and its own direction; the booking itself is never touched. The database is a fake
// that records every statement and refuses anything this action should not run.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const log = require("../src/helpers/log.helper");
const refundBooking = require("../src/modules/bookings/bookings.refundbooking");

const VISIT = new Date("2026-11-27T00:00:00.000Z");
const B = (o = {}) => ({
  id: 100, booking_id: "500100", booking_status: "3", booking_date: VISIT, checkin_time: "11:00 am", checkout_time: "11:30 am",
  booking_time_zone: "660", space_name: "Ubed Space", space_id: 565, user_id: 700, space_owner_id: 501, guest_firstname: "Ubed",
  total_price: "23.50", sub_total: "23.50", service_fee: "1.00", sniffspace_fee: "4.50", dog_fee: "0.00", payment_method: "1",
  paid_from_wallet: "0.00", paid_from_other: "23.50", discountamout: 0, discount_type: "", discount_id: 0, discount_liability: "",
  is_deleted: 0, ref_id: 0, ref_booking_id: 0, ...o,
});
const ACTOR = { id: 1, user: { id: 1, firstname: "Rohit", lastname: "A***" } };
const GUEST = (o = {}) => ({ amount_cents: 2250, direction: "c", description: "Refund for Space Booking ID 500100", ...o });
const HOST = (o = {}) => ({ amount_cents: 1800, direction: "d", description: "Deducted refund amount because the booking id 500100 is Canceled ", ...o });
const BODY = (entries, reason = "Client asked") => ({ reason, entries });

let db;
const keepQuery = sequelize.query;
const keepTx = sequelize.transaction;
const keepActivity = log.writeActivity;

beforeEach(() => {
  db = { statements: [], booking: B(), friends: [], guestBalance: "5.00", hostBalance: "1508.60", existingGuestRow: null, lock: 1, activity: [], nextId: 9000 };
  log.writeActivity = async (e) => db.activity.push(e);
  sequelize.transaction = async (work) => (work ? work({ fake: true }) : { commit: async () => {}, rollback: async () => {} });
  sequelize.query = async (sql, { replacements = {} } = {}) => {
    const s = String(sql).replace(/\s+/g, " ").trim();
    const record = (kind) => db.statements.push({ kind, sql: s, values: { ...replacements } });
    if (/^SELECT GET_LOCK/.test(s)) return record("get_lock"), [[{ got: db.lock }]];
    if (/^SELECT RELEASE_LOCK/.test(s)) return [[{}]];
    if (/FROM dtm_booking b WHERE b\.ref_id = :id/.test(s)) return [db.friends];
    if (/FROM dtm_booking b WHERE b\.id = :id/.test(s)) {
      /* Answer for the id asked for, so a friend’s booking is itself and not the parent. */
      const all = [db.booking, ...db.friends].filter(Boolean);
      const found = all.find((x) => Number(x.id) === Number(replacements.id));
      return [found ? [found] : []];
    }
    if (/FROM dtm_dog_transaction t WHERE t\.booking_id = :key/.test(s)) return [db.existingGuestRow ? [db.existingGuestRow] : []];
    if (/FROM dtm_dog_transaction t WHERE t\.userid = :userId ORDER BY t\.id DESC LIMIT 1 FOR UPDATE/.test(s)) return [db.guestBalance === null ? [] : [{ balance: db.guestBalance }]];
    if (/^INSERT INTO dtm_dog_transaction/.test(s)) return record("guest_row"), [(db.nextId += 1), 1];
    if (/FROM dtm_transaction t WHERE t\.userid = :hostId ORDER BY t\.id DESC LIMIT 1 FOR UPDATE/.test(s)) return [[{ balance: db.hostBalance }]];
    if (/^INSERT INTO dtm_transaction/.test(s)) return record("host_row"), [(db.nextId += 1), 1];
    if (s.startsWith("SELECT metadata FROM dtm_booking_logs")) return [db.events || []];
    if (/bd.id, bd.booking_id, bd.dog_name, bd.dog_cost FROM dtm_booking_dog/.test(s)) return [[]];
    if (s.startsWith("SELECT id, balance FROM dtm_dog_transaction WHERE userid")) return [[{ id: 9, balance: db.guestBalance }]];
    if (s.startsWith("SELECT id, balance FROM dtm_transaction WHERE userid")) return [[{ id: 10, balance: db.hostBalance }]];
    if (/FROM dtm_booking b LEFT JOIN dtm_booking_logs l/.test(s)) return [(db.links || []).filter((l) => String(l.code) === String(replacements.code))];
    if (s.startsWith("SELECT b.id, b.booking_id, b.booking_status, b.total_price")) return [(db.visits || []).filter((v) => String(v.booking_id) === String(replacements.code))];
    if (s.startsWith("SELECT id, type, amount, description, booking_id, created_date FROM dtm_transaction")) return [(db.hostRows || []).filter((r) => !replacements.keys || replacements.keys.map(String).includes(String(r.booking_id)))];
    if (s.startsWith("SELECT g.used_balance FROM dtm_gift_card")) return [db.card ? [{ used_balance: db.card.used }] : []];
    if (s.startsWith("SELECT COALESCE(SUM(-h.used_amount), 0) AS restored FROM dtm_gift_history")) return [[{ restored: db.cardRestored || 0 }]];
    if (s.startsWith("SELECT g.id, g.used_balance, g.to_user_id")) return [db.card ? [{ id: db.card.id, used_balance: db.card.used, to_user_id: 700 }] : []];
    if (s.startsWith("UPDATE dtm_gift_card SET used_balance")) return record("card_update"), [[], 1];
    if (s.startsWith("INSERT INTO dtm_gift_history")) return record("card_history"), [77, 1];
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

/* ---------------- the two sides, each with its own direction ---------------- */

test("both ledgers get their own amount and their own direction, and the booking is NOT touched", async () => {
  const r = await refundBooking.refundBooking(100, BODY({ 100: { guest: GUEST(), host: HOST() } }), ACTOR);
  assert.equal(r.status, "1");

  const guest = of("guest_row")[0].values;
  assert.equal(guest.type, "c");
  assert.equal(guest.amount, "22.50");
  assert.equal(guest.balance, "27.50", "5.00 + 22.50");
  assert.equal(guest.description, "Refund for Space Booking ID 500100");

  const host = of("host_row")[0].values;
  assert.equal(host.type, "d");
  assert.equal(host.amount, "18.00");
  assert.equal(host.balance, "1490.60", "1508.60 - 18.00");
  assert.match(of("host_row")[0].sql, /is_paid, booking_date, created_date, user_time_zone/);
  assert.match(of("host_row")[0].sql, /:balance, '0',/, "left unpaid so it joins the next payout");

  const sql = allSql();
  assert.ok(!/UPDATE dtm_booking /.test(sql), "the booking's status is never changed by a refund");
  assert.ok(!/dtm_booking_log /.test(sql), "the booking's status log is never changed by a refund");
});

test("the guest can be debited instead - a wallet paid out to the bank goes to zero", async () => {
  db.guestBalance = "120.00";
  const r = await refundBooking.refundBooking(
    100,
    BODY({ 100: { guest: GUEST({ amount_cents: 12000, direction: "d", description: "Sniffspace transferred the balance to your bank account" }) } }),
    ACTOR,
  );
  assert.equal(r.status, "1");
  assert.equal(of("guest_row")[0].values.type, "d");
  assert.equal(of("guest_row")[0].values.balance, "0.00");
  assert.equal(of("host_row").length, 0, "the host is untouched");
});

test("the host can be credited instead, with no refund to the guest at all", async () => {
  const r = await refundBooking.refundBooking(100, BODY({ 100: { host: HOST({ amount_cents: 2300, direction: "c", description: "Amount credited for the Booking id 500100 " }) } }), ACTOR);
  assert.equal(r.status, "1");
  assert.equal(of("guest_row").length, 0, "the guest's wallet is untouched");
  assert.equal(of("host_row")[0].values.type, "c");
  assert.equal(of("host_row")[0].values.balance, "1531.60", "1508.60 + 23.00");
  assert.equal(of("host_row")[0].values.description, "Amount credited for the Booking id 500100 ", "live's wording, trailing space kept");
});

test("the guest can be refunded with the host untouched (request K)", async () => {
  const r = await refundBooking.refundBooking(100, BODY({ 100: { guest: GUEST({ amount_cents: 2300 }) } }), ACTOR);
  assert.equal(r.status, "1");
  assert.equal(of("guest_row").length, 1);
  assert.equal(of("host_row").length, 0);
  assert.equal(r.data.bookings[0].host, null);
});

test("the two sides may be equal - the host carried the whole refund (request I)", async () => {
  const r = await refundBooking.refundBooking(100, BODY({ 100: { guest: GUEST({ amount_cents: 2000 }), host: HOST({ amount_cents: 2000, direction: "c" }) } }), ACTOR);
  assert.equal(r.status, "1");
  assert.equal(of("guest_row")[0].values.amount, "20.00");
  assert.equal(of("host_row")[0].values.amount, "20.00");
});

test("a debit larger than the guest balance is refused without an inaccurate entry", async () => {
  db.guestBalance = "58.00";
  const result = await refundBooking.refundBooking(100, BODY({ 100: { guest: GUEST({ amount_cents: 5900, direction: "d", description: "$59 refund to Paypal from Sniffspace Wallet" }) } }), ACTOR);
  assert.equal(result.type, "insufficient_balance");
  assert.equal(of("guest_row").length, 0);
});

test("a guest with no wallet history starts from zero", async () => {
  db.guestBalance = null;
  await refundBooking.refundBooking(100, BODY({ 100: { guest: GUEST({ amount_cents: 2250 }) } }), ACTOR);
  assert.equal(of("guest_row")[0].values.balance, "22.50");
});

/* ---------------- the refusals ---------------- */

test("an active paid booking can be refunded without a cancellation", async () => {
  db.booking = B({ booking_status: "1" });
  const r = await refundBooking.refundBooking(100, BODY({ 100: { guest: GUEST() } }), ACTOR);
  assert.equal(r.code, 200);
  assert.equal(of("guest_row").length, 1);
  assert.equal(db.booking.booking_status, "1");
});

test("money already recorded for the booking is never recorded twice", async () => {
  db.existingGuestRow = { id: 97013, type: "c", amount: "22.50" };
  const r = await refundBooking.refundBooking(100, BODY({ 100: { guest: GUEST(), host: HOST() } }), ACTOR);
  assert.equal(r.code, 409);
  assert.equal(r.type, "already_recorded");
  assert.match(r.message, /guest wallet already has an entry/i);
  assert.equal(of("guest_row").length, 0);
  assert.equal(db.activity.length, 0, "and nothing is logged as done");
});

test("nothing to do is refused rather than writing an empty refund", async () => {
  const r = await refundBooking.refundBooking(100, BODY({}), ACTOR);
  assert.equal(r.code, 400);
  assert.equal(r.type, "nothing_to_do");
  assert.equal(db.statements.length, 0);
});

test("a missing or deleted booking is refused", async () => {
  db.booking = null;
  assert.equal((await refundBooking.refundBooking(100, BODY({ 100: { guest: GUEST() } }), ACTOR)).code, 404);
  db.booking = B({ is_deleted: 1 });
  assert.equal((await refundBooking.refundBooking(100, BODY({ 100: { guest: GUEST() } }), ACTOR)).code, 404);
});

/* ---------------- locks and what is written down ---------------- */

test("the family lock comes first, then every wallet it touches, sorted - the app's own order", async () => {
  await refundBooking.refundBooking(100, BODY({ 100: { guest: GUEST(), host: HOST() } }), ACTOR);
  assert.deepEqual(
    of("get_lock").map((x) => x.values.lockKey),
    ["booking-family:100", "wallet:700", "wallet:host:501"],
  );
});

test("only the wallets that actually move are locked", async () => {
  await refundBooking.refundBooking(100, BODY({ 100: { host: HOST() } }), ACTOR);
  assert.deepEqual(
    of("get_lock").map((x) => x.values.lockKey),
    ["booking-family:100", "wallet:host:501"],
  );
});

test("a busy booking writes nothing", async () => {
  db.lock = 0;
  const r = await refundBooking.refundBooking(100, BODY({ 100: { guest: GUEST() } }), ACTOR);
  assert.equal(r.code, 409);
  assert.equal(r.type, "busy");
  assert.equal(of("guest_row").length, 0);
});

test("a friend's booking is refunded too, each with its own amounts", async () => {
  db.friends = [B({ id: 101, booking_id: "500100B", user_id: 702, ref_id: 100 })];
  const r = await refundBooking.refundBooking(
    100,
    BODY({ 100: { guest: GUEST({ amount_cents: 2000 }) }, 101: { guest: GUEST({ amount_cents: 1000, description: "Refund for Space Booking ID 500100B" }) } }),
    ACTOR,
  );
  assert.equal(r.status, "1");
  assert.equal(of("guest_row").length, 2);
  assert.deepEqual(
    of("guest_row").map((x) => x.values.amount),
    ["20.00", "10.00"],
  );
  assert.match(r.message, /^The refund is recorded for 2 bookings\.$/);
});

test("the activity log says which way each side moved, and nothing was sent", async () => {
  await refundBooking.refundBooking(100, BODY({ 100: { guest: GUEST(), host: HOST() } }), ACTOR);
  assert.equal(of("activity_row").length, 2, "a row for the guest and one for the host");
  assert.match(of("activity_row")[0].values.summary, /guest \+\$22\.50, host -\$18\.00/);
  assert.equal(db.activity.length, 1);
  assert.match(db.activity[0].description, /#500100 \(guest \+\$22\.50, host -\$18\.00\)\. Nothing was sent\./);
});

/* Owner, 27 November 2026: "The host amount me kuch bhi dalta hu to accept kar leta hai,
   validation nhi hai" and "sari validation server side honi chaiyye" - the ceiling is enforced
   here, so a slipped decimal point can never reach a ledger whatever the screen sends. */
test("neither side may be more than the booking's own total order value", async () => {
  const over = await refundBooking.refundBooking(100, BODY({ 100: { host: HOST({ amount_cents: 225000, direction: "c" }) } }), ACTOR);
  assert.equal(over.status, "0");
  assert.equal(over.code, 400);
  assert.equal(over.type, "amount_too_large");
  assert.match(over.message, /The host's credit on booking #500100 cannot be more than what was paid for it, \$23\.50\./);
  assert.equal(over.data.side, "host");
  assert.equal(over.data.max_cents, 2350);
  assert.equal(of("host_row").length, 0, "nothing is written");

  const guestOver = await refundBooking.refundBooking(100, BODY({ 100: { guest: GUEST({ amount_cents: 2351 }) } }), ACTOR);
  assert.equal(guestOver.type, "amount_too_large");
  assert.equal(guestOver.data.side, "guest");
  assert.equal(of("guest_row").length, 0);
});

test("exactly the total order value is allowed on either side", async () => {
  const r = await refundBooking.refundBooking(100, BODY({ 100: { guest: GUEST({ amount_cents: 2350 }), host: HOST({ amount_cents: 2350, direction: "c" }) } }), ACTOR);
  assert.equal(r.status, "1");
  assert.equal(of("guest_row")[0].values.amount, "23.50");
  assert.equal(of("host_row")[0].values.amount, "23.50");
});

test("a booking whose ceiling is checked is the one the entry is for, not the first in the family", async () => {
  db.friends = [B({ id: 101, booking_id: "500100B", user_id: 702, ref_id: 100, total_price: "10.00", service_fee: "1.00", sniffspace_fee: "2.00" })];
  const r = await refundBooking.refundBooking(100, BODY({ 101: { guest: GUEST({ amount_cents: 1500, description: "Refund for Space Booking ID 500100B" }) } }), ACTOR);
  assert.equal(r.code, 400);
  assert.equal(r.type, "amount_too_large");
  assert.match(r.message, /booking #500100B cannot be more than what was paid for it, \$10\.00\./);
});

/* ---------------- a gift card's share goes back onto the CARD (owner, 8 December 2026: "refund booking
   and creadit the host uske bhi", "meko kahi bhi missmatch nhi chiayye") ---------------- */

/* Staging booking 10's money: $25.00 of $76.00 paid by gift card 8, $51.00 by card. */
const GIFT = (o = {}) => B({ total_price: "76.00", sub_total: "76.00", sniffspace_fee: "15.00", discount_type: "giftcard", discount_id: 8, discountamout: 25,
  discount_liability: 0, paid_from_other: "51.00", ...o });

test("gift card: its share goes back onto the card under the card's own lock, the wallet untouched by it", async () => {
  db.booking = GIFT();
  db.card = { id: 8, used: "25.00" };
  const r = await refundBooking.refundBooking(100, BODY({ 100: { guest: GUEST({ amount_cents: 5000 }), gift_card: { amount_cents: 2500 } } }), ACTOR);
  assert.equal(r.status, "1", r.message);
  assert.equal(of("guest_row")[0].values.amount, "50.00");
  assert.equal(of("card_update")[0].values.used, "0.00");
  assert.equal(of("card_history")[0].values.used, -25);
  assert.deepEqual(of("get_lock").map((x) => x.values.lockKey), ["booking-family:100", "giftcard:8", "wallet:700"]);
  assert.equal(r.data.bookings[0].gift_card.amount_cents, 2500);
});

test("gift card: never more than the card's share less what is already back on it", async () => {
  db.booking = GIFT();
  db.card = { id: 8, used: "25.00" };
  db.cardRestored = 10;
  const r = await refundBooking.refundBooking(100, BODY({ 100: { gift_card: { amount_cents: 1501 } } }), ACTOR);
  assert.equal(r.code, 400);
  assert.equal(r.type, "amount_too_large");
  assert.match(r.message, /\$15\.00/);
  assert.equal(of("card_update").length, 0);
  const ok = await refundBooking.refundBooking(100, BODY({ 100: { gift_card: { amount_cents: 1500 } } }), ACTOR);
  assert.equal(ok.status, "1", "exactly what is left is allowed");
});

test("gift card: never more than the card shows as used", async () => {
  db.booking = GIFT();
  db.card = { id: 8, used: "4.00" };
  const r = await refundBooking.refundBooking(100, BODY({ 100: { gift_card: { amount_cents: 500 } } }), ACTOR);
  assert.equal(r.type, "amount_too_large");
  assert.match(r.message, /\$4\.00/);
});

test("gift card: a booking not paid with a gift card has no card to put money back on", async () => {
  const r = await refundBooking.refundBooking(100, BODY({ 100: { gift_card: { amount_cents: 500 } } }), ACTOR);
  assert.equal(r.code, 400);
  assert.equal(r.type, "not_gift_card");
  assert.equal(db.statements.filter((x) => x.kind !== "get_lock").length, 0);
});

test("gift card: a card that no longer exists is refused and nothing is written", async () => {
  db.booking = GIFT();
  db.card = null;
  const r = await refundBooking.refundBooking(100, BODY({ 100: { guest: GUEST({ amount_cents: 5000 }), gift_card: { amount_cents: 2500 } } }), ACTOR);
  assert.equal(r.code, 409);
  assert.equal(r.type, "gift_card_missing");
  assert.equal(of("guest_row").length, 0);
});

test("the refund preview splits a gift card booking: the wallet's part and the card's part, separately", async () => {
  db.booking = GIFT();
  db.card = { id: 8, used: "25.00" };
  const r = await refundBooking.preview(100);
  const [b] = r.data.bookings;
  assert.equal(b.guest.amount, 5000, "only the money paid by card goes to the wallet");
  assert.deepEqual([b.gift_card.id, b.gift_card.share_cents, b.gift_card.amount], [8, 2500, 2500]);
});

test("the refund preview of a host-carried coupon: what the guest paid less the fee, and no more host money than the host was paid", async () => {
  db.booking = B({ booking_status: "4", total_price: "63.50", sub_total: "63.50", sniffspace_fee: "6.25", discount_type: "coupon", discount_id: 65,
    discountamout: 31.25, discount_liability: 2, paid_from_other: "32.25" });
  db.hostRows = [{ id: 70, type: "c", amount: "25.00", description: "Booking id 500100 Completed", booking_id: "500100" }];
  const [b] = (await refundBooking.preview(100)).data.bookings;
  assert.equal(b.guest.amount, 3125);
  assert.equal(b.host.amount, 2500);
  assert.equal(b.gift_card, null);
});

test("the refund preview of a booking the host was never paid for: no host debit is proposed, and it is not 'already recorded'", async () => {
  db.booking = B({ booking_status: "3" });
  db.hostRows = [];
  const [b] = (await refundBooking.preview(100)).data.bookings;
  assert.equal(b.host.amount, 0);
  assert.equal(b.host.recorded, false, "the admin may still type a debit (request I)");
  assert.equal(b.guest.amount, 2250);
});

/* ---------------- friends' bookings share one code: the completion credit is placed by its amount ---------------- */
const shareCode = (credits) => {
  db.booking = B({ booking_id: "500100B" });
  db.visits = [db.booking, B({ id: 101, booking_id: "500100B", total_price: "14.00", sub_total: "14.00", sniffspace_fee: "3.00" })];
  db.links = [{ code: "500100B", booking_row: 100, action: null, metadata: null }, { code: "500100B", booking_row: 101, action: null, metadata: null }];
  db.hostRows = credits.map(([id, amount]) => ({ id, type: "c", amount, description: "Booking id 500100B Completed", booking_id: "500100B" }));
};

test("the refund preview of a friend's visit under a shared code: the host debit is that visit's own completion credit", async () => {
  shareCode([[70, "18.00"], [71, "10.00"]]);
  const [b] = (await refundBooking.preview(100)).data.bookings;
  assert.equal(b.host.amount, 1800);
  assert.equal(b.host.unclear, false);
  assert.deepEqual(b.host.credits.map((c) => c.amount_cents), [1800]);
});

test("the refund preview of a friend's visit whose completion credit cannot be told apart: no debit is proposed, and the screen is told why", async () => {
  shareCode([[70, "18.50"], [71, "10.00"]]);
  const [b] = (await refundBooking.preview(100)).data.bookings;
  assert.equal(b.host.amount, 0);
  assert.equal(b.host.unclear, true);
  assert.match(b.host.note, /cannot be matched to this visit/);
});

test("the body check: a gift-card-only entry is accepted, an empty entry names all three parts", () => {
  const { schemas } = require("../src/modules/bookings/bookings.validator");
  const body = schemas?.refundBookingBody || require("../src/modules/bookings/bookings.validator").refundBookingBody;
  assert.equal(body.validate({ reason: "Cancelled", entries: { 100: { gift_card: { amount_cents: 2500 } } } }).error, undefined);
  assert.match(body.validate({ reason: "Cancelled", entries: { 100: {} } }).error.message, /gift card/);
  assert.match(body.validate({ reason: "Cancelled", entries: {} }).error.message, /gift card/);
  assert.ok(body.validate({ reason: "Cancelled", entries: { 100: { gift_card: { amount_cents: 0 } } } }).error, "a $0.00 put-back is refused");
});
