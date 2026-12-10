// What a cancellation gives back and takes back, per booking (owner, 7-8 December 2026: "fix it
// properly", "har case cover karna positive negative", "meko kahi bhi missmatch nhi chiayye",
// "refund booking and creadit the host uske bhi").
//
// The fixtures are the ten discounted bookings on the staging copy, read on 7 December 2026,
// field for field (total, sub_total, fee, commission, discount, liability, what was paid), each
// with the host's real completion credit beside it. The old rule credited the guest
// sub_total - fee (the PRE-discount price) and debited the host 80% of that; these tests pin the
// app's own rule instead: the guest gets back what they paid less the $1 fee (a gift card's share
// going back onto the card), and the host gives back no more than their share of the booking.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const settlement = require("../src/modules/bookings/bookings.settlement");

const B = (o = {}) => ({
  id: 1, booking_id: "5001", booking_status: "4", booking_date: new Date("2026-08-01T00:00:00.000Z"), checkin_time: "10:00 am",
  booking_time_zone: "600", user_id: 7, space_owner_id: 9, total_price: "21.00", sub_total: "21.00", service_fee: "1.00",
  sniffspace_fee: "4.00", dog_fee: "0.00", payment_method: "1", paid_from_wallet: "0.00", paid_from_other: "21.00",
  discountamout: 0, discount_type: "", discount_id: 0, discount_liability: null, ...o,
});

/* The staging rows: [id, total, fee, commission, type, liability, discount_id, discount, paid_wallet, paid_other, payment_method, host's completion credit]. */
const STAGING = [
  [1, "12.25", "1.00", "2.25", "coupon", 1, 64, 5.63, "0", "6.62", "1", "9.00"],
  [2, "19.75", "1.00", "3.75", "coupon", 1, 64, 9.38, "0", "10.37", "1", "15.00"],
  [3, "19.75", "1.00", "3.00", "coupon", 2, 67, 3.75, "0", "16.00", "1", "12.00"],
  [4, "18.75", "0.00", "3.75", "giftcard", 0, 5, 18.75, "0", "0.00", "2", "15.00"],
  [8, "16.00", "1.00", "3.00", "coupon", 1, 64, 7.5, "0", "8.50", "1", "12.00"],
  [9, "26.00", "1.00", "4.00", "coupon", 2, 67, 5, "0", "21.00", "1", "16.00"],
  [10, "76.00", "1.00", "15.00", "giftcard", 0, 8, 25, "0", "51.00", "1", "60.00"],
  [12, "63.50", "1.00", "6.25", "coupon", 2, 65, 31.25, "0", "32.25", "1", "25.00"],
  [22, "26.25", "0.00", "5.25", "giftcard", 0, 7, 26.25, "0", "0.00", "2", "21.00"],
  [23, "27.25", "1.00", "5.25", "giftcard", 0, 7, 23.75, "0", "3.50", "1", "21.00"],
].map(([id, total, fee, com, type, liability, did, disc, pw, po, pm, credit]) => ({
  booking: B({ id, booking_id: `500${id}`, total_price: total, sub_total: total, service_fee: fee, sniffspace_fee: com, discount_type: type,
    discount_liability: liability, discount_id: did, discountamout: disc, paid_from_wallet: pw, paid_from_other: po, payment_method: pm }),
  credit: Math.round(Number(credit) * 100),
}));
const cents = (v) => Math.round(Number(v) * 100);

/* ---------------- the guest: what they paid, less the $1 fee ---------------- */

test("staging: no guest is credited more than they paid less the $1 fee, and a coupon is never paid out as money", () => {
  for (const { booking: b } of STAGING) {
    const a = settlement.amounts(b);
    const paid = cents(b.paid_from_wallet) + cents(b.paid_from_other) + (b.discount_type === "giftcard" ? cents(b.discountamout) : 0);
    assert.equal(a.guest, Math.max(0, paid - cents(b.service_fee)), `booking ${b.id}: what was paid (card included) less the fee`);
    assert.equal(a.guest, a.wallet + a.giftCard, `booking ${b.id}: wallet + card is the whole refund`);
  }
});

test("coupon, SniffSpace carries it (liability 1): booking 1 paid $6.62, gets $5.62 back, all to the wallet", () => {
  const a = settlement.amounts(STAGING[0].booking);
  assert.deepEqual([a.guest, a.wallet, a.giftCard], [562, 562, 0]);
});

test("coupon, the host carries it (liability 2): booking 12 paid $32.25, gets $31.25 - not the $62.50 of the old rule", () => {
  const a = settlement.amounts(STAGING[7].booking);
  assert.deepEqual([a.guest, a.wallet, a.giftCard], [3125, 3125, 0]);
});

test("gift card paid it all (booking 4, $0 fee): the $18.75 goes back onto the card, nothing to the wallet", () => {
  const a = settlement.amounts(STAGING[3].booking);
  assert.deepEqual([a.guest, a.wallet, a.giftCard, a.giftCardId], [1875, 0, 1875, 5]);
});

test("gift card paid part (booking 10): $25.00 back onto the card, the other $50.00 to the wallet", () => {
  const a = settlement.amounts(STAGING[6].booking);
  assert.deepEqual([a.guest, a.wallet, a.giftCard, a.giftCardId], [7500, 5000, 2500, 8]);
});

test("gift card paid most (booking 23): $23.75 to the card, $2.50 to the wallet", () => {
  const a = settlement.amounts(STAGING[9].booking);
  assert.deepEqual([a.guest, a.wallet, a.giftCard], [2625, 250, 2375]);
});

test("no discount: the whole price less the $1 fee", () => {
  const a = settlement.amounts(B());
  assert.deepEqual([a.guest, a.wallet, a.giftCard, a.giftCardId], [2000, 2000, 0, 0]);
});

test("the old spelling 'gift' is a gift card too", () => {
  const a = settlement.amounts(B({ ...STAGING[6].booking, discount_type: "gift" }));
  assert.deepEqual([a.wallet, a.giftCard], [5000, 2500]);
});

test("a gift card row with no card id is not a gift card: nothing can go back onto a card that is not named", () => {
  const a = settlement.amounts(B({ ...STAGING[6].booking, discount_id: 0 }));
  assert.equal(a.giftCard, 0);
  assert.equal(a.giftCardId, 0);
});

test("a free booking (payment method 3, no gift card) gets nothing back: nothing was paid", () => {
  const a = settlement.amounts(B({ payment_method: "3", paid_from_other: "0.00" }));
  assert.deepEqual([a.guest, a.wallet, a.giftCard], [0, 0, 0]);
});

test("a legacy row with 0.00 / 0.00 funding is not read as 'paid nothing' (BUG-2239): the price less the fee", () => {
  const a = settlement.amounts(B({ paid_from_wallet: "0.00", paid_from_other: "0.00" }));
  assert.equal(a.guest, 2000);
});

test("paid partly from the wallet: both parts count", () => {
  const a = settlement.amounts(B({ paid_from_wallet: "5.00", paid_from_other: "16.00" }));
  assert.equal(a.guest, 2000);
});

test("recorded funding lower than the price: the guest gets back what was really paid, never more", () => {
  const a = settlement.amounts(B({ paid_from_wallet: "0.00", paid_from_other: "15.00" }));
  assert.equal(a.guest, 1400);
});

test("a coupon bigger than the booking: the guest paid only the fee, so nothing comes back (never negative)", () => {
  const a = settlement.amounts(B({ discount_type: "coupon", discount_id: 3, discountamout: 25, discount_liability: 1, paid_from_other: "1.00" }));
  assert.deepEqual([a.guest, a.wallet], [0, 0]);
});

test("a negative fee is read as no fee, so it can never make the refund larger than the price", () => {
  const a = settlement.amounts(B({ service_fee: "-5.00" }));
  assert.equal(a.guest, 2100);
});

/* ---------------- the host: their share, as the completion cron paid it ---------------- */

test("staging: the host's share equals the completion credit the host really received, on all ten", () => {
  for (const { booking: b, credit } of STAGING) {
    assert.equal(settlement.amounts(b).hostShare, credit, `booking ${b.id}`);
  }
});

test("liability 2: the coupon comes off the host's share (booking 12: $25.00, not 80% of $62.50 = $50.00)", () => {
  assert.equal(settlement.amounts(STAGING[7].booking).hostShare, 2500);
});

test("Credit the host proposes the same share: request J's $18.00, not 80% of the total ($18.40)", () => {
  const j = B({ total_price: "23.00", sub_total: "23.00", sniffspace_fee: "4.00" });
  assert.equal(settlement.amounts(j).hostShare, 1800);
  assert.equal(settlement.amounts(j).hostCredit, 1800);
});

test("an extra-dog fee is SniffSpace's, not the host's", () => {
  assert.equal(settlement.amounts(B({ total_price: "26.00", sub_total: "21.00", dog_fee: "5.00" })).hostShare, 1600);
});

test("a host-carried coupon bigger than the booking: the share floors at $0.00", () => {
  const b = B({ discount_type: "coupon", discount_id: 3, discountamout: 40, discount_liability: "2" });
  assert.equal(settlement.amounts(b).hostShare, 0);
});

/* ---------------- what the host holds for this visit, read from the ledger ---------------- */

const row = (id, type, amount, description, o = {}) => ({ id, type, amount, description, booking_id: "50012", ...o });

test("held: the completion credit", () => {
  assert.equal(settlement.hostReceived([row(7, "c", "25.00", "Booking id 50012 Completed")]), 2500);
});

test("held: nothing yet - an upcoming booking has paid the host nothing", () => {
  assert.equal(settlement.hostReceived([]), 0);
});

test("held: an admin's own host credit counts too", () => {
  assert.equal(settlement.hostReceived([row(7, "c", "25.00", "Booking id 50012 Completed"), row(9, "c", "5.00", "Credit for booking #50012")]), 3000);
});

test("held: a completion credit reversed in Finance is no longer held", () => {
  assert.equal(settlement.hostReceived([row(7, "c", "25.00", "Booking id 50012 Completed"), row(11, "d", "25.00", "Reversal of transaction #7. wrong host")]), 0);
});

test("held: a corrected completion credit holds the corrected amount", () => {
  const rows = [row(7, "c", "25.00", "Booking id 50012 Completed"), row(11, "d", "25.00", "Reversal of transaction #7. typo"), row(12, "c", "20.00", "Correction of transaction #7. Booking id 50012 Completed")];
  assert.equal(settlement.hostReceived(rows), 2000);
});

test("held: refund debits and their reversals are not credits (they are counted as debits elsewhere)", () => {
  const rows = [row(7, "c", "25.00", "Booking id 50012 Completed"), row(8, "d", "10.00", "Refund for booking ID 50012"), row(9, "c", "10.00", "Reversal of transaction #8. wrong")];
  assert.equal(settlement.hostReceived(rows), 2500);
});

test("held: a row whose visit cannot be confirmed (shared friend code) is never counted", () => {
  assert.equal(settlement.hostReceived([row(7, "c", "25.00", "Booking id 50012 Completed", { ownership_unconfirmed: true })]), 0);
});

/* ---------------- the host debit: no more than the share, no more than held, less what was taken ---------------- */

test("host debit due = the smaller of the share and what is held, less what was already debited", () => {
  assert.equal(settlement.hostDue({ share: 2500, held: 2500, debited: 0 }), 2500);
  assert.equal(settlement.hostDue({ share: 2500, held: 0, debited: 0 }), 0, "an upcoming booking: nothing to take back");
  assert.equal(settlement.hostDue({ share: 2500, held: 6250, debited: 0 }), 2500, "never more than the share");
  assert.equal(settlement.hostDue({ share: 2500, held: 2500, debited: 1000 }), 1500, "less what was already taken");
  assert.equal(settlement.hostDue({ share: 2500, held: 2500, debited: 3000 }), 0, "never negative");
});

/* ---------------- friends' bookings: one code shared by several visits (staging 13/14 and 18/19) ----------------
   The completion cron writes "Booking id 50012B Completed" once per visit, worded the same for every
   visit of the code, so no audit trail says which credit is whose and scopeHostRows leaves them
   unconfirmed. Skipping them made a paid friend's host look unpaid: the cancellation took back $0
   and Credit the host proposed the whole share again. The amount tells them apart. */
const FRIEND = (o = {}) => B({ booking_id: "50012B", ref_id: 12, space_owner_id: 990000804, ...o });
const FRIEND_13 = FRIEND({ id: 13, total_price: "19.75", sub_total: "19.75", sniffspace_fee: "3.75" });
const FRIEND_14 = FRIEND({ id: 14, total_price: "44.75", sub_total: "44.75", sniffspace_fee: "8.75" });
const shared = (id, amount, description = "Booking id 50012B Completed", type = "c") => row(id, type, amount, description, { booking_id: "50012B", ownership_unconfirmed: true });
const STAGING_CREDITS = () => [shared(13, "15.00"), shared(14, "35.00")];

test("friends: each visit claims the completion credit of its own share (staging 50012B: $15 and $35)", () => {
  const visits = [FRIEND_13, FRIEND_14];
  const a = settlement.claimCompletionCredits(STAGING_CREDITS(), FRIEND_13, visits);
  const b = settlement.claimCompletionCredits(STAGING_CREDITS(), FRIEND_14, visits);
  assert.equal(settlement.hostReceived(a), 1500);
  assert.equal(settlement.hostReceived(b), 3500);
  assert.ok(!a.some((r) => r.completion_unclear) && !b.some((r) => r.completion_unclear));
  assert.equal(settlement.hostDue({ share: settlement.amounts(FRIEND_13).hostShare, held: settlement.hostReceived(a), debited: 0 }), 1500);
});

test("friends with the same share, both paid: each claims one credit, never both", () => {
  const twin = FRIEND({ id: 15, total_price: "19.75", sub_total: "19.75", sniffspace_fee: "3.75" });
  const rows = () => [shared(21, "15.00"), shared(22, "15.00")];
  const a = settlement.claimCompletionCredits(rows(), FRIEND_13, [FRIEND_13, twin]);
  const b = settlement.claimCompletionCredits(rows(), twin, [FRIEND_13, twin]);
  assert.equal(settlement.hostReceived(a), 1500);
  assert.equal(settlement.hostReceived(b), 1500);
  assert.notDeepEqual(a.filter((r) => !r.ownership_unconfirmed).map((r) => r.id), b.filter((r) => !r.ownership_unconfirmed).map((r) => r.id));
});

test("friends with the same share, only one paid: which one cannot be told, so a person must settle it", () => {
  const twin = FRIEND({ id: 15, total_price: "19.75", sub_total: "19.75", sniffspace_fee: "3.75" });
  const a = settlement.claimCompletionCredits([shared(21, "15.00")], FRIEND_13, [FRIEND_13, twin]);
  assert.equal(settlement.hostReceived(a), 0);
  assert.ok(a.some((r) => r.completion_unclear));
});

test("friends: a credit that matches no visit's share (the commission changed) is unclear, never quietly $0", () => {
  const a = settlement.claimCompletionCredits([shared(13, "16.00"), shared(14, "35.00")], FRIEND_13, [FRIEND_13, FRIEND_14]);
  assert.equal(settlement.hostReceived(a), 0);
  assert.ok(a.some((r) => r.completion_unclear));
});

test("friends: an upcoming visit has no completion credit to claim, and nothing is unclear", () => {
  const upcoming = FRIEND({ ...FRIEND_13, booking_status: "1" });
  const a = settlement.claimCompletionCredits([shared(14, "35.00")], upcoming, [upcoming, FRIEND_14]);
  assert.equal(settlement.hostReceived(a), 0);
  assert.ok(!a.some((r) => r.completion_unclear));
});

test("friends: a completed visit the cron never paid holds nothing, and nothing is unclear", () => {
  const a = settlement.claimCompletionCredits([shared(14, "35.00")], FRIEND_13, [FRIEND_13, FRIEND_14]);
  assert.equal(settlement.hostReceived(a), 0);
  assert.ok(!a.some((r) => r.completion_unclear));
  assert.equal(settlement.hostReceived(settlement.claimCompletionCredits([shared(14, "35.00")], FRIEND_14, [FRIEND_13, FRIEND_14])), 3500);
});

test("friends: a Finance reversal of the claimed credit goes with it, so nothing is held", () => {
  const rows = [...STAGING_CREDITS(), shared(30, "15.00", "Reversal of transaction #13. wrong host", "d")];
  assert.equal(settlement.hostReceived(settlement.claimCompletionCredits(rows, FRIEND_13, [FRIEND_13, FRIEND_14])), 0);
  assert.equal(settlement.hostReceived(settlement.claimCompletionCredits(rows, FRIEND_14, [FRIEND_13, FRIEND_14])), 3500);
});

test("friends: rows already confirmed, other wordings and other codes are left exactly as they were", () => {
  const rows = [row(5, "c", "25.00", "Booking id 50012 Completed"), shared(40, "5.00", "Credit for booking #50012B"), shared(13, "15.00")];
  const out = settlement.claimCompletionCredits(rows, FRIEND_13, [FRIEND_13, FRIEND_14]);
  assert.deepEqual(out[0], rows[0]);
  assert.equal(out[1].ownership_unconfirmed, true, "a manual credit is never claimed by amount");
  assert.equal(out[2].ownership_unconfirmed, undefined);
});
