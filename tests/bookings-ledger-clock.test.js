// Owner, 4 Dec 2026: "the times saved in the database ... correct the times so it is clear when and who booked".
// Proven read-only on the live copy that day. A booking's own "Booked" time is UTC and its log is Sydney, and both
// were already shown right. The money lines were not. dtm_dog_transaction / dtm_transaction.created_date is a
// TIMESTAMP with two writers:
// - the new app stores the real moment (new Date() on a "+00:00" connection): 1,843 of 1,843 booking payments since
//   1 Oct 2026 sit on the same minute as "Booked", and every one stores its visit day (booking_date) at 00:00 UTC;
// - the old site stored the UTC clock (gmdate) through a MySQL session on Sydney time, so the moment held is 10 h
//   (AEST) or 11 h (AEDT) early: 2,358 booking payments sit exactly that far before "Booked", and 2,358 of the 2,359
//   old-site rows store the visit day at Sydney midnight (13:00 / 14:00 UTC).
// The page showed every line as stored: an old-site payment made at 12:00 pm Sydney read 1:00 am, and the day printed
// beside it was the UTC day. SQL is stubbed; NODE_ENV=test (tests/_setup.js) blocks the network and every send.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const { ledgerInstant } = require("../src/helpers/ledger-clock.helper");
const { queries } = require("../src/modules/bookings/bookings.queries");
const helper = require("../src/modules/bookings/bookings.helper");
const { identity } = require("../src/services/identity.service");

const iso = (at) => (at ? at.toISOString() : null);

test("old-site row: the moment held is moved back to the real one (AEDT and AEST)", () => {
  /* Real 10 Feb 2026 01:00 UTC = 12:00 pm AEDT; the old site wrote "2026-02-10 01:00:00" as Sydney time. */
  assert.equal(iso(ledgerInstant("2026-02-09 14:00:00", "2026-02-14 13:00:00")), "2026-02-10T01:00:00.000Z");
  /* Real 1 Jul 2026 02:00 UTC = 12:00 pm AEST. */
  assert.equal(iso(ledgerInstant("2026-06-30 16:00:00", "2026-07-03 14:00:00")), "2026-07-01T02:00:00.000Z");
  /* The driver may hand back Date objects instead of text. */
  assert.equal(iso(ledgerInstant(new Date("2026-02-09T14:00:00Z"), new Date("2026-02-14T13:00:00Z"))), "2026-02-10T01:00:00.000Z");
});

test("new-app row and rows without the mark: the moment is kept as stored", () => {
  assert.equal(iso(ledgerInstant("2026-11-26 13:37:28", "2026-11-28 00:00:00")), "2026-11-26T13:37:28.000Z");
  for (const visit of [null, undefined, "", "0000-00-00 00:00:00", "2026-11-28 05:30:00", "garbage"]) {
    assert.equal(iso(ledgerInstant("2026-11-26 13:37:28", visit)), "2026-11-26T13:37:28.000Z", String(visit));
  }
  for (const created of [null, "", "0000-00-00 00:00:00", "garbage"]) assert.equal(ledgerInstant(created, "2026-02-14 13:00:00"), null, String(created));
});

const BOOKING = {
  id: 47062, booking_id: "50047062", space_id: 565, space_name: "Big Yard", booking_date: "2026-02-15", checkin_time: "09:00 am", checkout_time: "11:00 am",
  booking_time_zone: "AEDT", booking_status: "4", user_id: 700, user_name: "Donna E****", space_owner_id: 501, space_owner_name: "Sarah O****",
  total_price: "21.00", service_fee: "1.00", discountamout: "0", paid_from_wallet: "21.00", payment_method: "3", booking_created_dt: "2026-02-10 01:00:00",
  cancel_by: null, isinvitation: "0", ref_id: 0, ref_booking_id: 0, guest_firstname: "Donna", host_firstname: "Sarah", dogs: 1, guest_reviewed: 0, host_reviewed: 0,
  discount_type: "", discount_id: 0, discount_title: "", discount_rule_type: 0, sniffspace_fee: "4.00", dog_fee: "0", gst: "0", sub_total: "21.00",
  discount_liability: 0, paid_from_other: "0", transcation_id: "", completed_at: null, is_deleted: 0, space_exists: 565, space_address: "1 Park St", discount: "0",
};
const STUBBED = ["one", "dogs", "log", "reschedules", "reviews", "wallet", "hostLedger", "linked", "invitations", "chat", "giftCards"];
const saved = {};
beforeEach(() => {
  for (const k of STUBBED) saved[k] = queries[k];
  saved.lookup = identity.lookup;
  Object.assign(queries, {
    one: async (id) => (id === BOOKING.id ? BOOKING : null),
    dogs: async () => [], log: async () => [], reschedules: async () => [], reviews: async () => [], linked: async () => [], invitations: async () => [],
    chat: async () => ({ messages: 0, last_at: null }),
    giftCards: async () => ({ cards: [], history: [] }),
  });
  identity.lookup = async () => ({ ok: true, byId: new Map() });
});
afterEach(() => {
  for (const k of STUBBED) queries[k] = saved[k];
  identity.lookup = saved.lookup;
});

test("booking page: each wallet and host-earnings line shows its real Sydney day and time, row by row", async () => {
  queries.wallet = async () => [
    /* old site: paid 10 Feb 2026, 12:00 pm Sydney */
    { id: 11, userid: 700, type: "d", description: "Payment for Space Booking ID 50047062", amount: "21.00", balance: "0.00", created_date: "2026-02-09 14:00:00", booking_date: "2026-02-14 13:00:00" },
    /* new app: refunded 27 Nov 2026, 12:37 am Sydney (13:37 UTC the day before) */
    { id: 12, userid: 700, type: "c", description: "Refund for Space Booking ID 50047062", amount: "21.00", balance: "21.00", created_date: "2026-11-26 13:37:28", booking_date: "2026-11-28 00:00:00" },
  ];
  queries.hostLedger = async () => [
    /* old site: completed 16 Feb 2026, 2:15 pm Sydney; paid out 1 Mar 2026, 9:00 am Sydney (paid_date holds the real moment) */
    { id: 21, userid: 501, type: "c", description: "Booking id 50047062 Completed", amount: "16.00", balance: "16.00", is_paid: "1", paid_date: "2026-02-28 22:00:00", created_date: "2026-02-15 16:15:00", booking_id: "50047062", booking_date: "2026-02-14 13:00:00" },
  ];
  /* The fixture space has no state, so its zone is named by its offset ("UTC+11:00"); a real space prints "AEDT". */
  const page = await helper.getOne(BOOKING.id, false);
  const wallet = new Map(page.data.wallet.map((w) => [w.id, w]));
  assert.equal(wallet.get(11).day, "2026-02-10");
  assert.match(wallet.get(11).created_space_time, /^10\/02\/2026, 12:00\s?pm (AEDT|UTC\+11:00)$/);
  assert.equal(wallet.get(12).day, "2026-11-27", "the Sydney day of the moment, as the time beside it, not the UTC day");
  assert.match(wallet.get(12).created_space_time, /^27\/11\/2026, 12:37\s?am (AEDT|UTC\+11:00)$/);
  const [host] = page.data.host_ledger;
  assert.equal(host.day, "2026-02-16");
  assert.match(host.created_space_time, /^16\/02\/2026, 2:15\s?pm (AEDT|UTC\+11:00)$/);
  assert.equal(host.paid_day, "2026-03-01", "the paid moment is unchanged");
  assert.match(host.paid_space_time, /^01\/03\/2026, 9:00\s?am (AEDT|UTC\+11:00)$/);
});

test("booking page: the ledger reads carry the visit day the rule needs", () => {
  const source = require("node:fs").readFileSync(require.resolve("../src/modules/bookings/bookings.queries"), "utf8");
  assert.match(source, /wallet: \(key\) => select\("SELECT t\.id, t\.userid, t\.type, t\.description, t\.amount, t\.balance, t\.created_date, t\.booking_date FROM dtm_dog_transaction t/);
  assert.match(source, /hostLedger: async[\s\S]{0,200}?SELECT t\.id, t\.userid, t\.type, t\.description, t\.amount, t\.balance, t\.is_paid, t\.paid_date, t\.created_date, t\.booking_date, t\.booking_id FROM dtm_transaction t/);
});
