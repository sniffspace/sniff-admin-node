// Owner, 4 Dec 2026: "Booking filters not working proper, not results coming proper, each field, check properly".
// Every filter was proved read-only against what the list shows (staging, 100 bookings: all but one exact). The one
// that failed: the list prints a booking as "#50050", and searching for "#50050" found nothing - the "#" made it a
// word search, so neither the booking number nor the code matched. SQL is stubbed here; NODE_ENV=test
// (tests/_setup.js) blocks the network and every send.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const { queries } = require("../src/modules/bookings/bookings.queries");
const helper = require("../src/modules/bookings/bookings.helper");
const { identity } = require("../src/services/identity.service");

const PAGING = { page: 1, perPage: 25, sort: "id", order: "desc", limit: 25, offset: 0 };
const saved = {};
let seen;
let asked;
beforeEach(() => {
  Object.assign(saved, { list: queries.list, search: identity.search, lookup: identity.lookup });
  seen = null;
  asked = [];
  queries.list = async (filters) => {
    seen = filters;
    return { rows: [], total: 0, byStatus: [] };
  };
  identity.search = async (text) => {
    asked.push(text);
    return { ok: true, ids: [] };
  };
  identity.lookup = async () => {
    throw new Error("a masked list must not ask the sign-in store");
  };
});
afterEach(() => {
  queries.list = saved.list;
  Object.assign(identity, { search: saved.search, lookup: saved.lookup });
});

test("search: the booking as the list prints it (#50050, #500185B) finds it, like 50050 and 500185B do", async () => {
  for (const [typed, searched] of [["#50050", "50050"], ["# 50050", "50050"], ["##50047062", "50047062"], ["#500185B", "500185B"], ["50050", "50050"]]) {
    await helper.list({ search: typed }, PAGING, false);
    assert.equal(seen.search, searched, typed);
  }
  assert.deepEqual(asked, ["50047062", "500185B"], "a long number may be a mobile and a code with a letter is a word - both still ask the identity index, without the #");
});

test("search: a # that is not in front of a number is left alone", async () => {
  for (const typed of ["#Dog Park", "Space #1", "#"]) {
    await helper.list({ search: typed }, PAGING, false);
    assert.equal(seen.search, typed.trim(), typed);
  }
});

/*
 * The Discount filter and the "Gift card / coupon" column must agree booking for booking. The column (discountOf)
 * names a gift card whenever the booking's discount type is a gift card - live copy, 9 Oct 2026: 8 old-site
 * bookings record $0.00 against a card - but the filter wanted an amount above $0, so "Gift card" left those 8
 * out and "No discount" listed them. Each filter's SQL is EXECUTED here (an in-memory SQLite) over one booking of
 * every shape, and compared with what the column shows for the same rows.
 */
const { DatabaseSync } = require("node:sqlite");
const { buildWhere } = require("../src/modules/bookings/bookings.queries");
const { discountOf } = require("../src/modules/bookings/bookings.giftcards");
const { sequelize } = require("../src/bootstrap/database");

const BOOKINGS = [
  { id: 1, discountamout: 21, discount_type: "gift", discount_id: 31 },
  { id: 2, discountamout: 0, discount_type: "giftcard", discount_id: 32 },
  { id: 3, discountamout: null, discount_type: "Gift", discount_id: 0 },
  { id: 4, discountamout: 5, discount_type: " gift ", discount_id: 34 },
  { id: 5, discountamout: 4.5, discount_type: null, discount_id: 0 },
  { id: 6, discountamout: 4.5, discount_type: "coupon", discount_id: 7 },
  { id: 7, discountamout: 0.01, discount_type: "", discount_id: 0 },
  { id: 8, discountamout: 0, discount_type: "coupon", discount_id: 0 },
  { id: 9, discountamout: null, discount_type: null, discount_id: null },
  { id: 10, discountamout: -2, discount_type: "coupon", discount_id: 0 },
];
/* One row per use of a card; its description is the booking's row id. Booking 4's card was used and put back. */
const HISTORY = [
  { gift_id: 31, description: "1", used_amount: 21 },
  { gift_id: 32, description: " 2 ", used_amount: 50 },
  { gift_id: 34, description: "4", used_amount: 5 },
  { gift_id: 34, description: "4", used_amount: -5 },
];
/* What loadGiftCards hands discountOf for these rows (cents). */
const LOADED = {
  cards: new Map([[31, { coupen_code: "A" }], [32, { coupen_code: "B" }], [34, { coupen_code: "C" }]]),
  history: new Map([["31:1", { used: 2100, restored: 0 }], ["32:2", { used: 5000, restored: 0 }], ["34:4", { used: 500, restored: 500 }]]),
};
const shownAs = (b) => discountOf(b, LOADED);

/**
 * An in-memory database holding the bookings and the card history above.
 *
 * @returns {DatabaseSync} The database.
 */
const database = () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE dtm_booking (id INTEGER PRIMARY KEY, discountamout REAL, discount_type TEXT, discount_id INTEGER);
           CREATE TABLE dtm_gift_history (id INTEGER PRIMARY KEY AUTOINCREMENT, gift_id INTEGER, description TEXT, used_amount REAL);`);
  const booking = db.prepare("INSERT INTO dtm_booking VALUES (?, ?, ?, ?)");
  for (const b of BOOKINGS) booking.run(b.id, b.discountamout, b.discount_type, b.discount_id);
  const use = db.prepare("INSERT INTO dtm_gift_history (gift_id, description, used_amount) VALUES (?, ?, ?)");
  for (const h of HISTORY) use.run(h.gift_id, h.description, h.used_amount);
  return db;
};

test("discount filters: each choice lists exactly the bookings whose Gift card / coupon cell shows it", () => {
  const db = database();
  const rules = {
    any: (d) => d !== null,
    none: (d) => d === null,
    gift: (d) => d !== null && d.kind === "gift",
    coupon: (d) => d !== null && d.kind === "coupon",
    gift_check: (d) => d !== null && d.kind === "gift" && !d.matches,
  };
  for (const [choice, rule] of Object.entries(rules)) {
    const { where, replacements } = buildWhere({ discount: choice });
    assert.deepEqual(replacements, {}, choice);
    const got = db.prepare(`SELECT b.id FROM dtm_booking b WHERE ${where} ORDER BY b.id`).all().map((r) => r.id);
    assert.deepEqual(got, BOOKINGS.filter((b) => rule(shownAs(b))).map((b) => b.id), choice);
  }
  /* The shapes are all there: 4 gift cards (one at $0.00, one with no amount), 3 coupons, 3 with neither. */
  assert.deepEqual(BOOKINGS.map((b) => (shownAs(b) ? shownAs(b).kind : "-")).join(" "), "gift gift gift gift coupon coupon coupon - - -");
});

test("discount sort: bookings showing a gift card or coupon come first in amount order, the rest ('—') last, both ways", async () => {
  queries.list = saved.list;
  const db = database();
  const realQuery = sequelize.query;
  const seen = [];
  sequelize.query = async (sql) => {
    seen.push(String(sql).replace(/\s+/g, " "));
    return [[], []];
  };
  try {
    for (const order of ["asc", "desc"]) {
      seen.length = 0;
      await queries.list({}, { sort: "discount_cents", order, limit: 25, offset: 0 });
      const page = seen.find((sql) => sql.includes("FROM (SELECT b.id FROM dtm_booking b"));
      const orderBy = page.match(/ORDER BY (.+?) LIMIT :limit OFFSET :offset/)[1];
      const got = db.prepare(`SELECT b.id FROM dtm_booking b ORDER BY ${orderBy}`).all().map((r) => r.id);
      const sign = order === "asc" ? 1 : -1;
      const cents = (b) => Math.round(Number(b.discountamout || 0) * 100);
      const byAmount = (a, b) => sign * (cents(a) - cents(b) || a.id - b.id);
      const shown = BOOKINGS.filter((b) => shownAs(b)).sort(byAmount);
      const empty = BOOKINGS.filter((b) => !shownAs(b)).sort(byAmount);
      assert.deepEqual(got, [...shown, ...empty].map((b) => b.id), order);
    }
  } finally {
    sequelize.query = realQuery;
  }
});
