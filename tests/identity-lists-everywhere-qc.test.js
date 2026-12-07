// Owner, 4 Dec 2026: "Real details are shown - outside too, real data in place of ***, in the filters too, everywhere
// until it expires" and "the coupon also gets ** (like the gift card); when real details are shown it shows in full".
// This replaces CHANGE-3197 (lists, exports and pickers stayed masked after the code). After the code a list reads
// its people through identity.forList (kept per session, a few at a time, never waiting long): the people read show
// in full, the ones still being read keep their masked copies and are counted in identity_pending, so the screen asks
// again. Before the code nothing is read and everything - names, emails, the gift card code AND the coupon code - is
// masked. Exports stay masked: a downloaded file cannot expire with the window. SQL and the sign-in service are
// stubbed; NODE_ENV=test (tests/_setup.js) blocks the network and every send.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const { queries } = require("../src/modules/bookings/bookings.queries");
const helper = require("../src/modules/bookings/bookings.helper");
const calendar = require("../src/modules/bookings/bookings.calendar");
const gift = require("../src/modules/bookings/bookings.giftcards");
const { identity } = require("../src/services/identity.service");
const { sequelize } = require("../src/bootstrap/database");

const PAGING = { page: 1, perPage: 25, sort: "id", order: "desc", limit: 25, offset: 0 };
const REAL = new Map([[700, { email: "donna@example.test", lastname: "Evans", mobile: "0411222333", gender: "female", unreadable: false }]]);
const CARD = { id: 31, coupen_code: "SNIFF-AB12-CD34-EF56", from_first_name: "Sarah", from_last_name: "Smith", from_user_id: 0, transaction_id: "pi_123" };
const ROW = (o = {}) => ({
  id: 47062, booking_id: "50047062", space_id: 565, space_name: "Big Yard", booking_date: "2026-11-02", checkin_time: "09:00 am", checkout_time: "11:00 am", booking_time_zone: "AEDT",
  booking_status: "4", user_id: 700, user_name: "Donna E****", guest_masked_email: "do***@e****.test", space_owner_id: 501, space_owner_name: "Sarah O****", host_masked_email: "sa***@e****.test",
  total_price: "21.00", service_fee: "1.00", discountamout: "21.00", paid_from_wallet: "0.00", payment_method: "3", booking_created_dt: "2026-10-23 22:15:00", cancel_by: null, isinvitation: "0",
  ref_id: 0, ref_booking_id: 0, guest_firstname: "Donna", host_firstname: "Sarah", dogs: 1, guest_reviewed: 0, host_reviewed: 0,
  discount_type: "giftcard", discount_id: 31, discount_title: "", discount_rule_type: 1, ...o,
});
const COUPON = ROW({ id: 47061, booking_id: "50047061", discount_type: "coupen", discount_id: 4, discountamout: "3.00", discount_title: "DC-08-26SNIFF" });

const saved = {};
let listReads;
let answer;
beforeEach(() => {
  for (const k of ["list", "giftCards"]) saved[k] = queries[k];
  Object.assign(saved, { forList: identity.forList, lookup: identity.lookup, search: identity.search });
  listReads = [];
  /* The guest has been read in this window; the host is still being read. */
  answer = (people) => ({ ok: true, byId: new Map(people.filter((id) => REAL.has(id)).map((id) => [id, REAL.get(id)])), pending: new Set(people.filter((id) => !REAL.has(id))) });
  identity.forList = async (people) => {
    listReads.push(people.map(Number));
    return answer(people.map(Number));
  };
  identity.lookup = async () => {
    throw new Error("a list reads through forList, never the record page's read");
  };
  identity.search = async () => ({ ok: true, ids: [] });
  queries.list = async () => ({ rows: [ROW(), COUPON], total: 2, byStatus: [{ status: "4", n: 2 }] });
  queries.giftCards = async () => ({ cards: [CARD], history: [{ gift_id: 31, booking_row: "47062", used: "21.00", restored: "0.00" }] });
});
afterEach(() => {
  for (const k of ["list", "giftCards"]) queries[k] = saved[k];
  Object.assign(identity, { forList: saved.forList, lookup: saved.lookup, search: saved.search });
});

test("bookings list without the code: nothing is read; names, emails, the gift card code and the coupon code are masked", async () => {
  const out = await helper.list({}, PAGING, false);
  assert.equal(listReads.length, 0);
  const [g, c] = out.rows;
  assert.deepEqual([g.guest.name, g.guest.email, g.guest.identity], ["Donna E****", "do***@e****.test", "masked"]);
  assert.equal(g.discount.card.code, "•••• EF56");
  assert.equal(g.discount.card.bought_by.name, "Sarah S****");
  assert.equal(c.discount.title, "•••• NIFF", "the coupon code is masked like the gift card's");
  assert.equal(out.identity_revealed, false);
  assert.equal(out.identity_pending, 0);
});

test("bookings list after the code: people read show in full, people still being read keep their masked copies and are counted", async () => {
  const out = await helper.list({}, PAGING, true);
  assert.deepEqual(listReads, [[700, 501, 700, 501]], "one read for the page's people");
  const [g, c] = out.rows;
  assert.deepEqual([g.guest.name, g.guest.email, g.guest.identity], ["Donna Evans", "donna@example.test", "ok"]);
  assert.deepEqual([g.host.name, g.host.email, g.host.identity], ["Sarah O****", "sa***@e****.test", "pending"], "never a half-blank name while it is read");
  assert.equal(g.discount.card.code, "SNIFF-AB12-CD34-EF56");
  assert.equal(g.discount.card.bought_by.name, "Sarah Smith");
  assert.equal(c.discount.title, "DC-08-26SNIFF");
  assert.equal(out.identity_revealed, true);
  assert.equal(out.identity_pending, 1, "the host - the screen asks again");
  assert.equal(out.notice, null);
});

test("bookings list after the code, sign-in service unreachable: masked copies and a plain notice, nothing pending", async () => {
  answer = () => ({ ok: false, reason: "timeout" });
  const out = await helper.list({}, PAGING, true);
  assert.equal(out.rows[0].guest.name, "Donna E****");
  assert.equal(out.identity_pending, 0, "the screen does not keep asking");
  assert.match(out.notice, /could not be loaded/i);
  /* The codes are not the sign-in service's: they are still shown in full after the code. */
  assert.equal(out.rows[1].discount.title, "DC-08-26SNIFF");
});

test("the coupon mask never shows more than half a short code, nor more than its last four characters", () => {
  const coupon = (title) => gift.discountOf({ discount_type: "coupen", discountamout: "3.00", discount_title: title, discount_rule_type: 1 }).title;
  assert.deepEqual(["DOG5", "PUP10", "SNIFF1", "WOOF2026", "DC-08-26SNIFF", "  ", ""].map(coupon), ["•••• G5", "•••• 10", "•••• FF1", "•••• 2026", "•••• NIFF", "", ""]);
  assert.equal(gift.discountOf({ discount_type: "coupen", discountamout: "3.00", discount_title: " DOG5 " }, gift.NO_GIFT_CARDS, true).title, "DOG5");
});

test("booking calendar day after the code reads through forList and counts what is still pending", async () => {
  /* The day panel reads its rows with one SELECT (bookings.queries select): the database answers with one booking. */
  const realQuery = sequelize.query;
  sequelize.query = async () => [[{ ...ROW(), day_upcoming: 0, day_completed: 1, day_cancelled: 0 }], []];
  try {
    const out = (await calendar.day({ date: "2026-11-02" }, true)).data;
    assert.equal(listReads.length, 1);
    assert.equal(out.rows[0].guest.name, "Donna Evans");
    assert.equal(out.rows[0].host.identity, "pending");
    assert.equal(out.identity_pending, 1);
    listReads = [];
    const masked = (await calendar.day({ date: "2026-11-02" }, false)).data;
    assert.equal(listReads.length, 0);
    assert.equal(masked.rows[0].guest.name, "Donna E****");
    assert.equal(masked.identity_pending, 0);
  } finally {
    sequelize.query = realQuery;
  }
});
