// Owner, 3 Dec 2026: "Bookings list me giftcard ka bhi mention karo kisne itna kara ... abhi identify nhi ho para
// hai or verify bhi nhi ho para hai" - show the gift card on the Bookings list: who paid how much, so a gift-card
// booking can be found and checked. Every gift-card booking names its card (masked in every list), who bought the
// card, and whether the card's own history records the same amount. SQL is stubbed here; the real data was read on
// the 9 Oct live copy (73 gift-card bookings; the 8 old-site ones that record $0.00 against the card's real use).
// NODE_ENV=test (tests/_setup.js) blocks the network and every send; the export's activity row is stubbed.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const { sequelize } = require("../src/bootstrap/database");
const bq = require("../src/modules/bookings/bookings.queries");
const helper = require("../src/modules/bookings/bookings.helper");
const gift = require("../src/modules/bookings/bookings.giftcards");
const validator = require("../src/modules/bookings/bookings.validator");
const log = require("../src/helpers/log.helper");
const { identity } = require("../src/services/identity.service");

const { queries, buildWhere } = bq;

const CARD = (o = {}) => ({ id: 31, coupen_code: "SNIFF-AB12-CD34-EF56", from_first_name: "Sarah", from_last_name: "Smith", from_user_id: 0, transaction_id: "pi_123", ...o });
const BOOKING = (o = {}) => ({ id: 47062, user_id: 700, discount_type: "giftcard", discount_id: 31, discountamout: "21.00", discount_title: "", discount_rule_type: 1, ...o });
const loaded = (cards, history) => ({ cards: new Map(cards.map((c) => [c.id, c])), history: new Map(history) });
const ROW = (o) => ({
  id: 47062, booking_id: "50047062", space_id: 565, space_name: "Big Yard", booking_date: "2026-11-02", checkin_time: "09:00 am", checkout_time: "11:00 am", booking_time_zone: "AEDT",
  booking_status: "4", user_id: 700, user_name: "Donna E****", space_owner_id: 501, space_owner_name: "Sarah O****", total_price: "21.00", service_fee: "1.00", discountamout: "21.00",
  paid_from_wallet: "0.00", payment_method: "3", booking_created_dt: "2026-10-23 22:15:00", cancel_by: null, isinvitation: "0", ref_id: 0, ref_booking_id: 0,
  guest_firstname: "Donna", host_firstname: "Sarah", dogs: 1, guest_reviewed: 0, host_reviewed: 0,
  discount_type: "giftcard", discount_id: 31, discount_title: "", discount_rule_type: 1, ...o,
});

const saved = {};
beforeEach(() => {
  for (const k of ["list", "giftCards", "exportChunk", "one", "dogs", "log", "reschedules", "reviews", "wallet", "hostLedger", "linked", "invitations", "chat"]) saved[k] = queries[k];
  Object.assign(saved, { query: sequelize.query, writeActivity: log.writeActivity, lookup: identity.lookup, search: identity.search });
  queries.giftCards = async () => {
    throw new Error("an unexpected gift card read");
  };
  identity.search = async () => {
    throw new Error("the sign-in store must not be asked");
  };
});
afterEach(() => {
  for (const k of ["list", "giftCards", "exportChunk", "one", "dogs", "log", "reschedules", "reviews", "wallet", "hostLedger", "linked", "invitations", "chat"]) queries[k] = saved[k];
  sequelize.query = saved.query;
  log.writeActivity = saved.writeActivity;
  identity.lookup = saved.lookup;
  identity.search = saved.search;
});

test("a gift card shows its amount, its masked code, who bought it and that the card's history agrees", () => {
  const d = gift.discountOf(BOOKING(), loaded([CARD()], [["31:47062", { used: 2100, restored: 0 }]]));
  assert.deepEqual(d, {
    kind: "gift", label: "Gift card", amount_cents: 2100,
    card: { id: 31, code: "•••• EF56", bought_by: { kind: "no_account", id: null, name: "Sarah S****" }, missing: false },
    history: { used_cents: 2100, restored_cents: 0 },
    matches: true,
  });
});

test("who bought the card: the guest, another account, a buyer without an account, an admin", () => {
  const of = (card) => gift.discountOf(BOOKING(), loaded([card], [])).card.bought_by;
  assert.deepEqual(of(CARD({ from_user_id: 700 })), { kind: "guest", id: 700, name: null });
  assert.deepEqual(of(CARD({ from_user_id: 900 })), { kind: "account", id: 900, name: "Sarah S****" });
  assert.deepEqual(of(CARD({ from_user_id: 0 })), { kind: "no_account", id: null, name: "Sarah S****" });
  assert.deepEqual(of(CARD({ transaction_id: "ADMIN:7:2026-11-30" })), { kind: "admin", id: null, name: null });
  assert.deepEqual(of(CARD({ from_last_name: "" })), { kind: "no_account", id: null, name: "Sarah" });
  const text = (card) => gift.giftBuyerText(gift.discountOf(BOOKING(), loaded([card], [])));
  assert.deepEqual([CARD({ from_user_id: 700 }), CARD({ transaction_id: "ADMIN:1" }), CARD(), CARD({ from_first_name: "", from_last_name: "" })].map(text), ["The guest", "An admin", "Sarah S****", "Not recorded"]);
  assert.equal(gift.giftBuyerText(null), "");
});

test("does not match: a booking that records less (or nothing) than its card's history, or a use the card never recorded", () => {
  const legacy = gift.discountOf(BOOKING({ discount_type: "gift", discountamout: "0.00" }), loaded([CARD()], [["31:47062", { used: 5000, restored: 0 }]]));
  assert.equal(legacy.amount_cents, 0);
  assert.deepEqual(legacy.history, { used_cents: 5000, restored_cents: 0 });
  assert.equal(legacy.matches, false, "the 8 old-site bookings: $0.00 recorded, $50.00 used from the card");
  const unrecorded = gift.discountOf(BOOKING(), loaded([CARD()], []));
  assert.equal(unrecorded.history, null);
  assert.equal(unrecorded.matches, false);
  const putBack = gift.discountOf(BOOKING(), loaded([CARD()], [["31:47062", { used: 2100, restored: 2100 }]]));
  assert.equal(putBack.matches, true, "money put back on the card is shown beside the use, not netted against it");
  assert.equal(putBack.history.restored_cents, 2100);
  assert.equal(gift.discountOf(BOOKING({ id: 47063 }), loaded([CARD()], [["31:47062", { used: 2100, restored: 0 }]])).history, null, "another booking's use is never this booking's");
});

test("a card that cannot be found, both spellings, a coupon, and a booking with no discount", () => {
  assert.deepEqual(gift.discountOf(BOOKING(), loaded([], [])).card, { id: 31, code: null, bought_by: null, missing: true });
  assert.deepEqual(gift.discountOf(BOOKING({ discount_id: 0 }), loaded([], [])).card, { id: null, code: null, bought_by: null, missing: true });
  for (const type of ["gift", "GIFT ", " giftcard"]) assert.equal(gift.discountOf(BOOKING({ discount_type: type }), loaded([CARD()], [])).kind, "gift", type);
  /* The coupon code is masked until the access code, like the gift card's (owner, 4 Dec 2026), and in full after it. */
  assert.deepEqual(gift.discountOf(BOOKING({ discount_type: "coupen", discountamout: "3.00", discount_title: " DC-08-26SNIFF " })), { kind: "coupon", label: "Coupon", amount_cents: 300, title: "•••• NIFF" });
  assert.deepEqual(gift.discountOf(BOOKING({ discount_type: "coupen", discountamout: "3.00", discount_title: " DC-08-26SNIFF " }), loaded([], []), true), { kind: "coupon", label: "Coupon", amount_cents: 300, title: "DC-08-26SNIFF" });
  assert.equal(gift.discountOf(BOOKING({ discount_type: "", discountamout: "5.00", discount_rule_type: 2 })).label, "Discount");
  assert.equal(gift.discountOf(BOOKING({ discount_type: "", discountamout: "0.00" })), null);
  assert.equal(gift.discountOf(BOOKING({ discount_type: null, discountamout: null })), null);
});

test("after the access code the code and surname show in full (a booking's own page, and a list since 4 Dec 2026); before it, masked", () => {
  const page = gift.discountOf(BOOKING(), loaded([CARD({ from_user_id: 900 })], []), true);
  assert.equal(page.card.code, "SNIFF-AB12-CD34-EF56");
  assert.equal(page.card.bought_by.name, "Sarah Smith");
  assert.equal(gift.discountOf(BOOKING(), loaded([CARD({ from_user_id: 900 })], [])).card.code, "•••• EF56");
});

test("the cards are read only when a row used one, once for the page, by unique ids", async () => {
  let asked = 0;
  queries.giftCards = async () => {
    asked += 1;
    throw new Error("must not read");
  };
  assert.equal(await gift.loadGiftCards([BOOKING({ discount_type: "coupen" }), BOOKING({ discount_id: 0 }), BOOKING({ discount_type: null })]), gift.NO_GIFT_CARDS);
  assert.equal(asked, 0);
  let seen;
  queries.giftCards = async (cardIds, bookingRows) => {
    seen = { cardIds, bookingRows };
    return { cards: [CARD()], history: [{ gift_id: 31, booking_row: "47062", used: "21.00", restored: "0.00" }] };
  };
  const got = await gift.loadGiftCards([BOOKING(), BOOKING({ id: 47063 }), BOOKING({ id: 47064, discount_id: 32 }), BOOKING({ id: 47065, discount_type: "coupen" })]);
  assert.deepEqual(seen, { cardIds: [31, 32], bookingRows: ["47062", "47063", "47064"] });
  assert.deepEqual(got.history.get("31:47062"), { used: 2100, restored: 0 });
  assert.equal(got.cards.get(31).coupen_code, "SNIFF-AB12-CD34-EF56");
});

test("SQL: the card reads are bound, the check filter reads the card's history, and no discount sorts last both ways", async () => {
  queries.giftCards = saved.giftCards; // the real reads, against the recording stub below
  const seen = [];
  sequelize.query = async (sql, options = {}) => {
    seen.push({ sql: String(sql).replace(/\s+/g, " "), replacements: options.replacements });
    return [[], []];
  };
  await queries.giftCards([31, 32], ["47062", "47063"]);
  const [cards, history] = seen;
  assert.match(cards.sql, /^SELECT \/\*\+ MAX_EXECUTION_TIME\(\d+\) \*\/ g\.id, g\.coupen_code/);
  assert.match(cards.sql, /FROM dtm_gift_card g WHERE g\.id IN \(:cardIds\)$/);
  assert.deepEqual(cards.replacements, { cardIds: [31, 32] });
  assert.match(history.sql, /WHERE h\.gift_id IN \(:cardIds\) AND TRIM\(h\.description\) IN \(:bookingRows\) GROUP BY h\.gift_id, TRIM\(h\.description\)/);
  assert.deepEqual(history.replacements, { cardIds: [31, 32], bookingRows: ["47062", "47063"] });

  const { where } = buildWhere({ discount: "gift_check" });
  assert.match(where, /^\(LOWER\(TRIM\(COALESCE\(b\.discount_type, ''\)\)\) IN \('gift', 'giftcard'\) AND ROUND\(COALESCE\(b\.discountamout, 0\) \* 100\) <> COALESCE\(\(/);
  assert.match(where, /FROM dtm_gift_history h\s+WHERE h\.gift_id = b\.discount_id AND h\.used_amount > 0 AND TRIM\(h\.description\) = CAST\(b\.id AS CHAR\)\), 0\)\)/);
  assert.doesNotMatch(buildWhere({ discount: "gift" }).where, /dtm_gift_history/, "the plain Gift card choice reads no card history");

  for (const order of ["asc", "desc"]) {
    seen.length = 0;
    await queries.list({}, { sort: "discount_cents", order, limit: 25, offset: 0 });
    const page = seen.find((q) => q.sql.includes("FROM (SELECT b.id FROM dtm_booking b"));
    const dir = order.toUpperCase();
    /* Live copy, 4 Dec 2026: 46,843 bookings hold NULL and 23 hold 0 - both "no discount". Sorted by the bare column,
       the 23 came first in a descending list (ids 601, 398, 187 above 47134); folded to 0 they tie and the id decides.
       The empty group is exactly the bookings the column shows as "—" (executed in tests/bookings-filters-qc). */
    assert.ok(page.sql.includes(`ORDER BY (COALESCE(b.discountamout, 0) <= 0 AND NOT LOWER(TRIM(COALESCE(b.discount_type, ''))) IN ('gift', 'giftcard')), COALESCE(b.discountamout, 0) ${dir}, b.id ${dir} LIMIT :limit OFFSET :offset`), order);
    assert.ok(page.sql.startsWith("SELECT /*+") && page.sql.includes("b.discount_id, b.discount_type, b.discount_title, b.discount_rule_type FROM (SELECT b.id"), "the page reads its discount columns");
  }
});

test("validation: the new Discount choice and sort key are accepted; anything else is refused", () => {
  assert.equal(validator.list.validate({ discount: "gift_check" }).error, undefined);
  assert.equal(validator.list.validate({ sort: "discount_cents", order: "desc" }).error, undefined);
  assert.ok(validator.list.validate({ discount: "gift_checks" }).error);
  assert.ok(validator.list.validate({ sort: "discountamout" }).error);
});

test("the list: every row says its gift card or coupon - masked before the access code, in full after it (owner, 4 Dec 2026)", async () => {
  queries.list = async () => ({
    rows: [ROW(), ROW({ id: 47061, booking_id: "50047061", discount_type: "coupen", discount_id: 4, discountamout: "3.00", discount_title: "DC-08-26SNIFF", payment_method: "1" }), ROW({ id: 47060, booking_id: "50047060", discount_type: "", discount_id: 0, discountamout: "0.00", payment_method: "1" })],
    total: 3,
    byStatus: [{ status: "4", n: 3 }],
  });
  let reads = 0;
  queries.giftCards = async (cardIds, bookingRows) => {
    reads += 1;
    assert.deepEqual({ cardIds, bookingRows }, { cardIds: [31], bookingRows: ["47062"] });
    return { cards: [CARD({ from_user_id: 900 })], history: [{ gift_id: 31, booking_row: "47062", used: "21.00", restored: "0.00" }] };
  };
  const savedForList = identity.forList;
  identity.forList = async () => ({ ok: true, byId: new Map(), pending: new Set() });
  try {
    const paging = { page: 1, perPage: 25, sort: "discount_cents", order: "desc", limit: 25, offset: 0 };
    const res = await helper.list({}, paging, true);
    assert.equal(reads, 1, "one read for the page");
    const [g, c, none] = res.rows;
    assert.equal(g.discount.card.code, "SNIFF-AB12-CD34-EF56", "after the access code a list shows the code in full");
    assert.equal(g.discount.card.bought_by.name, "Sarah Smith");
    assert.equal(g.discount.matches, true);
    assert.equal(g.paid_cents, 0, "Guest paid is unchanged: the booking price less the gift card");
    assert.deepEqual(c.discount, { kind: "coupon", label: "Coupon", amount_cents: 300, title: "DC-08-26SNIFF" });
    assert.equal(none.discount, null);
    const masked = await helper.list({}, paging, false);
    assert.equal(masked.rows[0].discount.card.code, "•••• EF56");
    assert.equal(masked.rows[0].discount.card.bought_by.name, "Sarah S****");
    assert.equal(masked.rows[1].discount.title, "•••• NIFF");
  } finally {
    identity.forList = savedForList;
  }
});

test("the export: four gift card columns at the end, so every earlier column keeps its place", async () => {
  let chunk = 0;
  queries.exportChunk = async () => {
    chunk += 1;
    return chunk > 1 ? [] : [ROW({ discount_type: "gift", discountamout: "0.00" }), ROW({ id: 47061, booking_id: "50047061", discount_type: "coupen", discount_id: 4, discountamout: "3.00", discount_title: "DC-08-26SNIFF", payment_method: "1" })];
  };
  queries.giftCards = async () => ({ cards: [CARD()], history: [{ gift_id: 31, booking_row: "47062", used: "50.00", restored: "0.00" }] });
  let activity = null;
  log.writeActivity = async (row) => {
    activity = row;
  };
  const out = [];
  const res = { write: (text) => out.push(text), end: () => out.push("<end>") };
  await helper.writeExport(res, { data: { filters: {}, total: 2, ascending: false, revealed: false } }, { user: { id: 1 } }, () => false);
  const lines = out.join("").replace(/^﻿/, "").split("\r\n").filter((l) => l && l !== "<end>");
  const cells = (line) => line.slice(1, -1).split('","');
  const header = cells(lines[0]);
  assert.deepEqual(header.slice(-5), ["Host reviewed", "Gift card", "Gift card bought by", "Gift card history ($)", "Gift card matches its history"]);
  assert.deepEqual(cells(lines[1]).slice(-4), ["•••• EF56", "Sarah S****", "50.00", "No"], "the old-site shape: $0.00 recorded, $50.00 used from the card");
  assert.deepEqual(cells(lines[2]).slice(-4), ["", "", "", ""], "a coupon booking leaves them empty");
  assert.equal(cells(lines[1]).length, header.length);
  assert.ok(activity && /Bookings exported to CSV: 2 of 2 rows/.test(activity.description));
});

test("a booking's own page carries its gift card; with the access code, the code and the buyer's surname in full", async () => {
  const booking = ROW({ sniffspace_fee: "4.00", dog_fee: "0", gst: "0", sub_total: "21.00", discount_liability: 0, paid_from_other: "0", transcation_id: "pi_1", completed_at: null, is_deleted: 0, space_exists: 565, space_address: "1 Park St", discount: "21.00", coupen_type: 1 });
  queries.one = async (id) => (id === 47062 ? booking : id === 47061 ? { ...booking, id: 47061, discount_type: "coupen", discount_id: 4, discountamout: "3.00" } : null);
  queries.dogs = async () => [];
  queries.log = async () => [];
  queries.reschedules = async () => [];
  queries.reviews = async () => [];
  queries.wallet = async () => [];
  queries.hostLedger = async () => [];
  queries.linked = async () => [];
  queries.invitations = async () => [];
  queries.chat = async () => ({ messages: 0, last_at: null });
  queries.giftCards = async () => ({ cards: [CARD({ from_user_id: 900 })], history: [{ gift_id: 31, booking_row: "47062", used: "21.00", restored: "0.00" }] });
  identity.lookup = async () => ({ ok: true, byId: new Map() });
  const masked = await helper.getOne(47062, false);
  assert.equal(masked.data.money.gift_card.card.code, "•••• EF56");
  assert.equal(masked.data.money.gift_card.card.bought_by.name, "Sarah S****");
  assert.equal(masked.data.money.gift_card.matches, true);
  assert.equal(masked.data.money.gift_card_cents, 2100, "the existing field is unchanged");
  const full = await helper.getOne(47062, true);
  assert.equal(full.data.money.gift_card.card.code, "SNIFF-AB12-CD34-EF56");
  assert.equal(full.data.money.gift_card.card.bought_by.name, "Sarah Smith");
  queries.giftCards = async () => {
    throw new Error("a coupon booking must not read gift cards");
  };
  const coupon = await helper.getOne(47061, false);
  assert.equal(coupon.data.money.gift_card, null);
});
