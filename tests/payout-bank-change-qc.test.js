// The old admin marks a host's bank details as updated on its payment list
// (mod_admintransaction/model/hosttransaction.php): the default account was changed after it was made, and the
// change is at most one calendar month old. The new admin must judge the same rows the same way (client,
// 22 Dec 2026). One thing the old rule never met: the app stamps a NEW account's created_date in UTC and its
// updated_date on the site's clock, so the two differ by the Sydney offset although nothing was changed
// (measured on staging: two accounts exactly 39,600 seconds apart).
const { test } = require("node:test");
const assert = require("node:assert/strict");

const { bankChange, maskedBank } = require("../src/modules/finance/finance.bank-change");

/** A moment on the site's clock, given as its Sydney wall-clock text in December (UTC+11) or July (UTC+10). */
const DAY = 24 * 3600 * 1000;
const sydney = (text, offsetHours) => new Date(Date.parse(`${text.replace(" ", "T")}Z`) - offsetHours * 3600 * 1000);

test("an old-site account that was never changed is not marked: both dates carry the same stamp", () => {
  assert.deepEqual(bankChange("2026-12-01 09:00:00", "2026-12-01 09:00:00", sydney("2026-12-02 09:00:00", 11)), { changed: false, changed_at: null });
});

test("an account changed after it was made is marked, and says when", () => {
  assert.deepEqual(bankChange("2025-03-01 09:00:00", "2026-12-12 10:30:00", sydney("2026-12-22 15:00:00", 11)), { changed: true, changed_at: "2026-12-12T10:30:00.000Z" });
});

test("the mark lasts one calendar month, to the second, as the old page counts it", () => {
  const created = "2025-03-01 09:00:00";
  const updated = "2026-11-22 04:00:00";
  assert.equal(bankChange(created, updated, sydney("2026-12-22 03:59:59", 11)).changed, true);
  assert.equal(bankChange(created, updated, sydney("2026-12-22 04:00:00", 11)).changed, true);
  assert.equal(bankChange(created, updated, sydney("2026-12-22 04:00:01", 11)).changed, false);
  /* A month is the calendar's, not 31 days: a change on 1 February stops being marked after 1 March. */
  assert.equal(bankChange(created, "2026-02-01 00:00:00", sydney("2026-03-03 00:00:00", 11)).changed, false);
  /* The 31st has no twin in a shorter month: the mark ends on that month's last day. */
  assert.equal(bankChange(created, "2026-01-31 10:00:00", sydney("2026-02-28 10:00:00", 11)).changed, true);
  assert.equal(bankChange(created, "2026-01-31 10:00:00", sydney("2026-02-28 10:00:01", 11)).changed, false);
});

test("a brand-new account made in the app is not marked: its two dates are one moment on two clocks", () => {
  /* Staging row 2: created 05:50:32 UTC, updated 16:50:32 on the site's clock (UTC+11). */
  assert.equal(bankChange("2026-10-28 05:50:32", "2026-10-28 16:50:32", sydney("2026-10-29 09:00:00", 11)).changed, false);
  /* Winter: the site's clock is ten hours ahead. */
  assert.equal(bankChange("2026-07-01 02:00:00", "2026-07-01 12:00:00", sydney("2026-07-02 09:00:00", 10)).changed, false);
  /* The two stamps are taken a moment apart and may fall either side of a second. */
  assert.equal(bankChange("2026-10-28 05:50:32", "2026-10-28 16:50:33", sydney("2026-10-29 09:00:00", 11)).changed, false);
});

test("an app account touched after it was made is marked (staging row 4: 27 seconds later)", () => {
  assert.equal(bankChange("2026-12-17 06:16:44", "2026-12-17 17:17:11", sydney("2026-12-22 15:00:00", 11)).changed, true);
});

test("a change stamped on the site's clock is marked at once, not eleven hours later", () => {
  assert.equal(bankChange("2025-03-01 09:00:00", "2026-12-22 15:00:00", sydney("2026-12-22 15:00:05", 11)).changed, true);
});

test("nothing to judge: no account, a missing date, the old site's zero date", () => {
  for (const [created, updated] of [[null, null], ["2026-12-01 09:00:00", null], [null, "2026-12-01 09:00:00"], ["0000-00-00 00:00:00", "2026-12-21 09:00:00"], ["2026-12-01 09:00:00", "0000-00-00 00:00:00"]]) {
    assert.deepEqual(bankChange(created, updated, sydney("2026-12-22 15:00:00", 11)), { changed: false, changed_at: null }, `${created} / ${updated}`);
  }
});

test("masked bank details: the stored masked copy, with only the last three digits of the account", () => {
  const stored = { bsb_code: "0623**", bank_name: "C*********** B***", account_number: "******4321", account_holder_name: "J*** S****" };
  const expected = { bank_name: "C*********** B***", bsb: "0623**", account_ending: "321" };
  assert.deepEqual(maskedBank(stored), expected);
  assert.deepEqual(maskedBank(JSON.stringify(stored)), expected);
  assert.deepEqual(maskedBank(Buffer.from(JSON.stringify(stored))), expected);
});

test("masked bank details never pass on more than the masked copy holds", () => {
  /* A full number in the copy (it should never be there) still leaves only its last three digits and a masked BSB. */
  assert.deepEqual(maskedBank({ bsb_code: "062-345", bank_name: "Any Bank", account_number: "12345678" }), { bank_name: "Any Bank", bsb: "0623**", account_ending: "678" });
  assert.deepEqual(maskedBank({ account_number: "******21" }), { bank_name: "", bsb: "", account_ending: "21" });
  assert.equal(maskedBank({ bank_name: "x".repeat(300) }).bank_name.length, 80);
});

test("masked bank details: nothing readable gives nothing", () => {
  for (const value of [null, undefined, "", "not json", "[]", "42", {}, { account_number: "", bank_name: " " }, { bank_name: { nested: true } }]) assert.equal(maskedBank(value), null, JSON.stringify(value));
});

/* ---------------- through the real payouts list ---------------- */

const { installLedger } = require("./_sqlite-ledger");
const payouts = require("../src/modules/finance/finance.payouts");
const invoice = require("../src/modules/finance/invoice/invoice.file");

const HOST = 501;
const PAGE = { offset: 0, limit: 50, sort: "amount_cents", order: "desc" };

/**
 * One host with one unpaid October booking, and the bank row the host query answers with.
 *
 * @param {import("node:test").TestContext} t - The test.
 * @param {object} bank - bank_id, bank_created, bank_updated and bank_display of the host's default account.
 * @returns {Promise<object>} The host's row on the "To pay" list.
 */
const toPayRow = async (t, bank) => {
  t.mock.method(invoice, "fileState", async (hostId, month, year) => ({ exists: false, name: `invoice_${month}_${year}_${hostId}.pdf`, made_at: null, size: 0 }));
  const hostRow = { id: HOST, firstname: "Kim", masked_lastname: "T****", masked_email: "k****@e****.com", masked_mobile: null, accountid: "1501", spaces: "Test Paddock", ...bank };
  installLedger(
    t,
    {
      dtm_transaction: [{ id: 1, userid: HOST, booking_id: "50040006", type: "c", description: "Booking id 50040006 Completed", amount: 50, balance: 50, is_paid: "0", paid_date: null, booking_date: "2026-10-01 00:00:00", created_date: "2026-10-01 00:00:00", user_time_zone: "600" }],
      dtm_booking: [{ id: 40006, booking_id: "50040006", space_id: 20, space_owner_id: HOST, user_id: 900, booking_date: "2026-10-01 00:00:00", space_address: "1 Paddock Lane", sniffspace_fee: 2, service_fee: 1, sub_total: 20, booking_time_zone: "600", booking_status: "4", is_deleted: 0 }],
      dtm_user: [{ id: HOST, firstname: "Kim", lastname: "T****" }],
      dtm_customer_withdraw_methods: [],
      dtm_spaces: [{ id: 20, userid: HOST, name: "Test Paddock", state: "NSW", latitude: -33.87, longitude: 151.21 }],
    },
    [["GROUP_CONCAT(s.name", [hostRow]]],
  );
  const answer = await payouts.list({ month: 10, year: 2026, state: "to_pay" }, PAGE);
  assert.equal(answer.rows.length, 1);
  return answer.rows[0];
};

test("the To pay list carries the masked bank details and marks an account changed this month", async (t) => {
  const changed = new Date(Date.now() - 5 * DAY).toISOString().slice(0, 19).replace("T", " ");
  const row = await toPayRow(t, { bank_id: 3, bank_created: "2025-03-01 09:00:00", bank_updated: changed, bank_display: JSON.stringify({ bsb_code: "0623**", bank_name: "C*********** B***", account_number: "******4321" }) });
  assert.deepEqual(row.host.bank, { on_file: true, changed_recently: true, changed_at: `${changed.replace(" ", "T")}.000Z`, masked: { bank_name: "C*********** B***", bsb: "0623**", account_ending: "321" } });
});

test("the To pay list does not mark an account nobody changed, and a host without an account has no bank details", async (t) => {
  const steady = await toPayRow(t, { bank_id: 3, bank_created: "2026-10-28 05:50:32", bank_updated: "2026-10-28 16:50:32", bank_display: null });
  assert.deepEqual(steady.host.bank, { on_file: true, changed_recently: false, changed_at: null, masked: null });
});

test("a host with no bank account: nothing on file, nothing masked, nothing marked", async (t) => {
  const none = await toPayRow(t, { bank_id: null, bank_created: null, bank_updated: null, bank_display: null });
  assert.deepEqual(none.host.bank, { on_file: false, changed_recently: false, changed_at: null, masked: null });
});
