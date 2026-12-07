// BUG-3326 - the new admin's Finance screens must read the ledgers on the clock the old site reads them on.
//
// dtm_transaction / dtm_dog_transaction keep booking_date and paid_date as TIMESTAMPs. The old site's MySQL
// session runs on Sydney time, so a visit day the old site saved is Sydney midnight - 14:00 (AEST) or 13:00
// (AEDT) UTC the day before, which is what this service's "+00:00" connection reads (measured on the 9 Oct
// live copy: 42,514 host credits and 96,309 wallet rows sit exactly on Sydney midnight). A row the app saves
// holds 00:00 UTC of its visit day. The old admin's "Mark as paid" stamps paid_date with the real moment:
// the client's own October invoice prints "Payment Date: 02-11-2026" for a stored 2026-11-01 20:56 UTC and
// its first row "01-10-2026" for a booking stored 2026-09-30 14:00 UTC.
//
// So a month is the Sydney month of the stored instant, a visit day is its Sydney day, and a payment is
// stamped with the real moment. The fixture below is host 6953's own pattern: old-site rows on the 1st, the
// 15th and the 1st of the next month, app rows on the 1st and the last day, a cancellation debit, and a
// September the old admin paid at 09:39 on 1 October in Sydney.
//
// The real payout, invoice, correction and ledger code runs on an in-memory SQL engine
// (tests/_sqlite-ledger.js); only the host's name row, the invoice folder and the sends are stubbed.
const { test } = require("node:test");
const assert = require("node:assert/strict");

const { installLedger } = require("./_sqlite-ledger");
const payouts = require("../src/modules/finance/finance.payouts");
const ledger = require("../src/modules/finance/finance.ledger");
const sniffbank = require("../src/modules/finance/finance.sniffbank");
const { correct } = require("../src/modules/finance/finance.correction");
const invoiceData = require("../src/modules/finance/invoice/invoice.data");
const { dmy } = require("../src/modules/finance/invoice/invoice.model");
const invoice = require("../src/modules/finance/invoice/invoice.file");
const mail = require("../src/modules/finance/finance.payout-mail");
const log = require("../src/helpers/log.helper");
const clock = require("../src/helpers/clock.helper");
const { ActivityLog } = require("../src/models");

const HOST = 501;
const PAGE = { offset: 0, limit: 50, sort: "amount_cents", order: "desc" };
const ADMIN = { id: 5, user: { id: 5, firstname: "Test", lastname: "Admin" } };
const SEPTEMBER_PAID = "2026-09-30 23:39:00"; // 09:39 on Thursday 1 October in Sydney

/* [id, code, type, amount, stored booking_date, the visit day it stands for]. */
const LEDGER = [
  [1, "50040001", "c", 186.0, "2026-08-31 14:00:00", "2026-09-01"], // old site, 1 September (AEST)
  [2, "50040002", "c", 5388.0, "2026-09-10 14:00:00", "2026-09-11"], // old site
  [3, "50040003", "c", 138.0, "2026-09-30 14:00:00", "2026-10-01"], // old site, 1 October (still AEST)
  [4, "50040004", "c", 5510.4, "2026-10-14 13:00:00", "2026-10-15"], // old site (AEDT)
  [5, "50040005", "c", 96.0, "2026-10-31 13:00:00", "2026-11-01"], // old site, 1 November (AEDT)
  [6, "50040006", "c", 50.0, "2026-10-01 00:00:00", "2026-10-01"], // app, 1 October
  [7, "50040007", "c", 40.0, "2026-10-31 00:00:00", "2026-10-31"], // app, 31 October
  [8, "50040008", "c", 30.0, "2026-11-01 00:00:00", "2026-11-01"], // app, 1 November
];

/**
 * The host's ledger: September paid by the old admin, everything after it unpaid unless named.
 *
 * @param {number[]} [paidIds] - Further rows to show as paid.
 * @param {string} [paidAt] - The stored paid_date of those rows.
 * @returns {object[]} dtm_transaction rows as stored.
 */
const ledgerRows = (paidIds = [], paidAt = null) => {
  let balance = 0;
  const rows = LEDGER.map(([id, code, type, amount, bookingDate]) => {
    balance += amount;
    const paid = id <= 2 || paidIds.includes(id);
    return {
      id, userid: HOST, booking_id: code, type, description: `Booking id ${code} Completed`, amount, balance,
      is_paid: paid ? "1" : "0", paid_date: id <= 2 ? SEPTEMBER_PAID : paid ? paidAt : null,
      booking_date: bookingDate, created_date: bookingDate, user_time_zone: "600",
    };
  });
  /* A cancellation debit, counted (as the app counts it) in the month it was written on the row's own clock: 20 October. */
  rows.push({
    id: 9, userid: HOST, booking_id: "50040004", type: "d", description: "Booking id 50040004 Cancellation", amount: 10.0, balance: balance - 10,
    is_paid: paidIds.includes(9) ? "1" : "0", paid_date: paidIds.includes(9) ? paidAt : null,
    booking_date: "2026-10-14 13:00:00", created_date: "2026-10-20 03:00:00", user_time_zone: "660",
  });
  return rows;
};

/**
 * Puts the host's ledger, bookings, bank row and space in the engine and stubs the invoice folder.
 *
 * @param {import("node:test").TestContext} t - The test.
 * @param {object} [options] - { paidIds, paidAt } for ledgerRows.
 * @returns {ReturnType<typeof installLedger>} The engine.
 */
const setup = (t, { paidIds = [], paidAt = null } = {}) => {
  t.mock.method(invoice, "fileState", async (hostId, month, year) => ({ exists: false, name: `invoice_${month}_${year}_${hostId}.pdf`, made_at: null, size: 0 }));
  const bookings = LEDGER.map(([id, code, , , , day]) => ({
    id: 40000 + id, booking_id: code, space_id: 20, space_owner_id: HOST, user_id: 900, booking_date: `${day} 00:00:00`,
    space_address: "1 Paddock Lane, Testville NSW 2000", sniffspace_fee: 2, service_fee: 1, sub_total: 20, booking_time_zone: "600", booking_status: "4", is_deleted: 0,
  }));
  const hostRow = { id: HOST, firstname: "Kim", masked_lastname: "T****", masked_email: "k****@e****.com", masked_mobile: null, accountid: "1501", spaces: "Test Paddock", bank_id: 3, bank_created: null, bank_updated: null };
  return installLedger(
    t,
    {
      dtm_transaction: ledgerRows(paidIds, paidAt),
      dtm_booking: bookings,
      dtm_user: [{ id: HOST, firstname: "Kim", lastname: "T****" }],
      dtm_customer_withdraw_methods: [{ id: 3, userid: HOST, is_default: "1", display_data: JSON.stringify({ account_number: "******4321" }) }],
      dtm_spaces: [{ id: 20, userid: HOST, name: "Test Paddock", state: "NSW", latitude: -33.87, longitude: 151.21 }],
    },
    [["GROUP_CONCAT(s.name", [hostRow]]],
  );
};

test("BUG-3326: To pay for October holds every booking of 1-31 October on the Sydney calendar, old site and app alike", async (t) => {
  setup(t);
  const october = await payouts.list({ month: 10, year: 2026, state: "to_pay" }, PAGE);
  assert.deepEqual(
    october.rows.map((r) => [r.id, r.credit_rows, r.credits_cents, r.debit_rows, r.debits_cents, r.amount_cents]),
    [[HOST, 4, 573840, 1, 1000, 572840]],
    "1 October (old site and app) and 31 October are October's; 1 November is not",
  );
  const september = await payouts.list({ month: 9, year: 2026, state: "to_pay" }, PAGE);
  assert.deepEqual(september.rows.map((r) => r.id), [], "1 October's booking is not left in September");
  const november = await payouts.list({ month: 11, year: 2026, state: "to_pay" }, PAGE);
  assert.deepEqual(november.rows.map((r) => [r.id, r.credits_cents]), [[HOST, 12600]], "1 November, old site and app, is November's");
});

test("BUG-3326: a paid month adds up as the old admin paid it and shows when it was paid on the Sydney clock", async (t) => {
  setup(t);
  const september = await payouts.list({ month: 9, year: 2026, state: "paid" }, PAGE);
  assert.deepEqual(september.rows.map((r) => [r.id, r.credits_cents, r.paid_at]), [[HOST, 557400, "2026-10-01T09:39:00.000Z"]], "$186.00 + $5,388.00, paid at 09:39 on 1 October");
  const august = await payouts.list({ month: 8, year: 2026, state: "paid" }, PAGE);
  assert.deepEqual(august.rows.map((r) => r.id), [], "1 September's booking is not August's");
  const detail = await payouts.detail(HOST, 9, 2026);
  assert.deepEqual(
    detail.data.rows.map((r) => [r.id, r.booking_date, r.paid_at, r.paid_space_time]),
    [
      [1, "2026-09-01", "2026-10-01T09:39:00.000Z", "01/10/2026, 9:39 am AEST"],
      [2, "2026-09-11", "2026-10-01T09:39:00.000Z", "01/10/2026, 9:39 am AEST"],
    ],
    "each row says it was paid at 9:39 am on 1 October, in the space's own zone too",
  );
});

test("BUG-3326: one host's October lists its rows with their Sydney visit days", async (t) => {
  setup(t);
  const res = await payouts.detail(HOST, 10, 2026);
  assert.equal(res.status, "1", res.message);
  assert.deepEqual(res.data.rows.map((r) => [r.id, r.booking_date]), [[3, "2026-10-01"], [4, "2026-10-15"], [6, "2026-10-01"], [7, "2026-10-31"], [9, "2026-10-15"]]);
  assert.equal(res.data.to_pay.credits_cents, 573840);
  assert.equal(res.data.to_pay.to_pay_cents, 572840);
});

test("BUG-3326: Mark as paid settles exactly October's Sydney rows and records the real moment it was paid", async (t) => {
  const { rows } = setup(t);
  t.mock.method(log, "writeActivity", async () => {});
  t.mock.method(invoice, "makeInvoice", async () => ({ made: false, reason: "not made in this test" }));
  const sent = t.mock.method(mail, "sendPayoutEmail", async () => ({ sent: false, skipped: true, reason: "test" }));
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-01T20:56:00Z") }); // 07:56 on Monday 2 November in Sydney
  const { data } = await payouts.detail(HOST, 10, 2026);
  const res = await payouts.markPaid(HOST, { month: 10, year: 2026, fingerprint: data.to_pay.fingerprint }, ADMIN);
  assert.equal(res.status, "1", res.message);
  assert.equal(res.data.amount_cents, 572840);
  assert.deepEqual(
    rows("SELECT id, is_paid, paid_date FROM dtm_transaction WHERE booking_id <> '0' ORDER BY id").map((r) => [r.id, r.is_paid, r.paid_date]),
    [
      [1, "1", SEPTEMBER_PAID], [2, "1", SEPTEMBER_PAID],
      [3, "1", "2026-11-01 20:56:00"], [4, "1", "2026-11-01 20:56:00"], [5, "0", null],
      [6, "1", "2026-11-01 20:56:00"], [7, "1", "2026-11-01 20:56:00"], [8, "0", null], [9, "1", "2026-11-01 20:56:00"],
    ],
    "the rows of 1-31 October are paid, stamped with the real moment as the old admin stamps it; 1 November waits for November",
  );
  assert.deepEqual(rows("SELECT type, amount, booking_date, created_date FROM dtm_transaction WHERE booking_id = '0'"), [
    { type: "d", amount: 5728.4, booking_date: "2026-11-01 20:56:00", created_date: "2026-11-01 20:56:00" },
  ]);
  assert.equal(sent.mock.callCount(), 1);
  const again = await payouts.markPaid(HOST, { month: 10, year: 2026, fingerprint: data.to_pay.fingerprint }, ADMIN);
  assert.equal(again.type, "already_paid", "a second click changes nothing");
  assert.equal(sent.mock.callCount(), 1, "and sends nothing");
});

test("BUG-3326: reversing a 1 October credit dates the reversal 1 October, so both stay in October", async (t) => {
  const { rows } = setup(t);
  t.mock.method(ActivityLog, "create", async () => ({}));
  const res = await correct(3, { mode: "reverse", reason: "Duplicate booking credit" }, ADMIN);
  assert.equal(res.code, 200, res.message);
  /* The day is written as "YYYY-MM-DD", which a MySQL TIMESTAMP stores as that day's 00:00 on this "+00:00" connection; datetime() reads it the same way. */
  assert.deepEqual(rows("SELECT type, amount, datetime(booking_date) AS booking_date FROM dtm_transaction WHERE description LIKE 'Reversal of transaction #3.%'"), [{ type: "d", amount: 138, booking_date: "2026-10-01 00:00:00" }]);
  const october = await payouts.list({ month: 10, year: 2026, state: "to_pay" }, PAGE);
  assert.deepEqual(october.rows.map((r) => [r.credits_cents, r.debits_cents]), [[573840, 14800]]);
  const september = await payouts.list({ month: 9, year: 2026, state: "to_pay" }, PAGE);
  assert.deepEqual(september.rows.map((r) => r.id), []);
});

test("BUG-3326: the invoice is made from the Sydney month and prints Sydney days, as the old site's invoice does", async (t) => {
  /* October paid by the old admin at 07:56 on 2 November in Sydney - the client's own October invoice. */
  setup(t, { paidIds: [3, 4, 6, 7, 9], paidAt: "2026-11-01 20:56:00" });
  const rows = await invoiceData.rowsOf(HOST, 10, 2026);
  assert.deepEqual(
    rows.map((r) => [r.booking_id, r.type, r.booking_date]).sort((a, b) => (a[2] + a[1]).localeCompare(b[2] + b[1])),
    [
      ["50040003", "c", "2026-10-01 00:00:00"],
      ["50040006", "c", "2026-10-01 10:00:00"],
      ["50040004", "c", "2026-10-15 00:00:00"],
      ["50040004", "d", "2026-10-15 00:00:00"],
      ["50040007", "c", "2026-10-31 11:00:00"],
    ],
  );
  assert.equal(dmy(rows.find((r) => r.booking_id === "50040003").booking_date), "01-10-2026");
  const payment = await invoiceData.paymentOf(HOST, 10, 2026);
  assert.deepEqual(payment, { paid_date: "2026-11-02 07:56:00", account_number: "******4321" });
  assert.equal(dmy(payment.paid_date), "02-11-2026", "the client's invoice says Payment Date: 02-11-2026");
  const closing = await invoiceData.closingOf(HOST, 9, 2026);
  assert.deepEqual(closing, { is_paid: "1", closing_balance: "5574" }, "September closes on its own last row, not on 1 October's");
});

test("BUG-3326: Host transactions filters a visit day on the Sydney calendar and shows each row's visit day and paid moment there", async (t) => {
  setup(t);
  const byId = { offset: 0, limit: 50, sort: "id", order: "asc" };
  const oneDay = await ledger.list({ host_id: HOST, booking_from: "2026-10-01", booking_to: "2026-10-01" }, byId);
  assert.deepEqual(oneDay.rows.map((r) => [r.id, r.booking_date]), [[3, "2026-10-01"], [6, "2026-10-01"]], "both 1 October bookings, nothing else");
  const paid = await ledger.list({ host_id: HOST, paid: "yes" }, byId);
  assert.deepEqual(paid.rows.map((r) => [r.id, r.booking_date, r.paid_at]), [
    [1, "2026-09-01", "2026-10-01T09:39:00.000Z"],
    [2, "2026-09-11", "2026-10-01T09:39:00.000Z"],
  ]);
});

test("BUG-3326: a guest wallet movement shows the visit day the old site saved", async (t) => {
  installLedger(t, {
    dtm_dog_transaction: [
      { id: 1, userid: 900, booking_id: "40003", type: "d", description: "Payment for Space Booking ID 50040003", amount: 21, balance: 0, booking_date: "2026-09-30 14:00:00", created_date: "2026-09-20 01:00:00" },
      { id: 2, userid: 900, booking_id: "40006", type: "d", description: "Payment for Space Booking ID 50040006", amount: 21, balance: 0, booking_date: "2026-10-01 00:00:00", created_date: "2026-09-21 01:00:00" },
    ],
  });
  const res = await sniffbank.movements({ guest_id: 900 }, { offset: 0, limit: 50, sort: "id", order: "asc" });
  assert.deepEqual(res.rows.map((r) => [r.id, r.booking_date]), [[1, "2026-10-01"], [2, "2026-10-01"]]);
});

test("BUG-3326: each Sydney month starts at the instant the clock helper names, 2009-2040", () => {
  const pad = (n) => String(n).padStart(2, "0");
  for (let year = 2009; year <= 2040; year += 1) {
    for (let month = 1; month <= 12; month += 1) {
      const at = new Date(`${clock.monthStartUtc(year, month).replace(" ", "T")}Z`);
      assert.equal(clock.wallClock(at), `${year}-${pad(month)}-01 00:00:00`, `${year}-${pad(month)} starts at Sydney midnight`);
      const before = clock.wallClock(new Date(at.getTime() - 1000)).slice(0, 7);
      assert.equal(before, month === 1 ? `${year - 1}-12` : `${year}-${pad(month - 1)}`, `one second earlier is still the month before ${year}-${pad(month)}`);
    }
  }
});

test("BUG-3326: a stored instant reads on the Sydney clock, exact on both daylight-saving Sundays; a zero or missing date reads as nothing", () => {
  assert.equal(clock.siteWallOf(new Date("2026-09-30T14:00:00Z")), "2026-10-01 00:00:00");
  assert.equal(clock.siteWallOf("2026-11-01 20:56:00"), "2026-11-02 07:56:00");
  assert.equal(clock.siteDayOf("2026-04-04 13:00:00"), "2026-04-05", "old-site midnight on the Sunday daylight saving ends");
  assert.equal(clock.siteDayOf("2026-10-03 14:00:00"), "2026-10-04", "old-site midnight on the Sunday daylight saving starts");
  assert.equal(clock.siteDayOf("2026-10-01 00:00:00"), "2026-10-01", "an app row");
  for (const nothing of [null, undefined, "", "0000-00-00 00:00:00", new Date(Number.NaN), "not a date"]) {
    assert.equal(clock.siteWallOf(nothing), null, `nothing for ${String(nothing)}`);
    assert.equal(clock.siteDayOf(nothing), null);
  }
});
