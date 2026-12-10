const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const cancellation = require("../src/modules/bookings/bookings.cancel");
const cancelOnly = require("../src/modules/bookings/bookings.cancelonly");
const { cancelOnlyBody } = require("../src/modules/bookings/bookings.validator");
const locks = require("../src/helpers/lock.helper");
const log = require("../src/helpers/log.helper");

const both = "host_debit_guest_credit";
const actor = { id: 1, user: { id: 1, firstname: "Test" } };

/* A completed visit whose host was paid its $16.00 share ($21.00 less the $1 fee and the $4.00
   commission) by the completion cron - the only host money a cancellation may take back (owner,
   8 December 2026). */
const COMPLETION = { id: 4, type: "c", amount: "16.00", description: "Booking id 50017 Completed", booking_id: "50017" };

function scenario(t, amounts = {}) {
  const booking = { id: 17, booking_id: "50017", booking_status: "4", user_id: 2, space_owner_id: 5, sub_total: "21.00", service_fee: "1.00", total_price: "21.00", sniffspace_fee: "4.00", payment_method: "1", ...amounts };
  const state = { guest: [], host: [COMPLETION], events: [], writes: [], failHost: false };
  t.mock.method(cancellation, "loadBooking", async () => booking);
  t.mock.method(cancellation, "childrenOf", async () => []);
  t.mock.method(locks, "withNamedLocks", async (_keys, _busy, work) => work({}));
  t.mock.method(log, "writeActivity", async () => {});
  t.mock.method(sequelize, "transaction", async work => {
    const staged = [];
    const result = await work(staged);
    state.writes.push(...staged);
    if (staged.some(r => r.sql.startsWith("UPDATE dtm_booking SET"))) booking.booking_status = "3";
    return result;
  });
  t.mock.method(sequelize, "query", async (sql, { replacements, transaction }) => {
    if (sql.includes("SELECT t.id, t.type, t.amount, t.description FROM dtm_dog_transaction")) return [state.guest];
    if (sql.includes("FROM dtm_booking b LEFT JOIN dtm_booking_logs")) return [state.links || []];
    if (sql.startsWith("SELECT metadata FROM dtm_booking_logs")) return [state.events];
    if (sql.startsWith("SELECT id, type, amount, description, booking_id, created_date FROM dtm_transaction")) return [state.host];
    if (sql.startsWith("SELECT t.balance FROM dtm_dog_transaction")) return [[{ balance: "3.50" }]];
    if (sql.startsWith("SELECT t.balance FROM dtm_transaction")) return [[{ balance: "50.00" }]];
    if (sql.startsWith("INSERT INTO dtm_transaction") && state.failHost) throw new Error("Host write failed");
    if (sql.includes("FROM dtm_booking_log l WHERE l.book_id")) return [[]];
    assert.ok(transaction, "every write must use the same transaction");
    transaction.push({ sql, values: replacements });
    if (sql.startsWith("UPDATE dtm_booking SET")) return [[], 1];
    if (sql.startsWith("INSERT INTO")) return [100 + transaction.length, 1];
    assert.fail("Unexpected query " + sql);
  });
  return {
    state, preview: () => cancelOnly.preview(17),
    post: (mode, quote) => cancelOnly.cancelBooking(17, { side: "guest", reason: "Visit cancelled", settlement_mode: mode, settlement_quote: quote }, actor),
  };
}

for (const mode of [both, "guest_credit", "none"]) {
  test("confirmation applies the reviewed settlement to the correct balances: " + mode, async t => {
    const { state, preview, post } = scenario(t);
    state.guest = [{ id: 5, type: "c", amount: "2.00" }];
    state.host = [COMPLETION, { id: 8, type: "d", amount: "1.00", description: "Refund for booking ID 50017" }];
    const { data } = await preview();
    assert.equal(data.bookings[0].wallet_credit_cents, 1800);
    assert.equal(data.bookings[0].host_debit_cents, 1500);
    assert.equal(state.writes.length, 0);
    const result = await post(mode, data.settlement_quotes[mode]);
    assert.equal(result.code, 200);
    const guest = state.writes.filter(w => w.sql.startsWith("INSERT INTO dtm_dog_transaction")).map(w => w.values);
    const host = state.writes.filter(w => w.sql.startsWith("INSERT INTO dtm_transaction")).map(w => w.values);
    assert.deepEqual(guest.map(r => [r.amount, r.balance]), mode === "none" ? [] : [["18.00", "21.50"]]);
    assert.deepEqual(host.map(r => [r.type, r.amount, r.balance]), mode === both ? [["d", "15.00", "35.00"]] : []);
    assert.equal((await post(mode, data.settlement_quotes[mode])).code, 409);
  });
}

test("a changed quote or a host write failure cannot leave money or a cancelled booking behind", async t => {
  const { state, preview, post } = scenario(t);
  const initial = await preview();
  state.guest.push({ id: 40, type: "c", amount: "9.00" });
  assert.equal((await post(both, initial.data.settlement_quotes[both])).type, "settlement_changed");
  assert.deepEqual(state.writes, []);
  const quote = (await preview()).data.settlement_quotes[both];
  state.failHost = true;
  await assert.rejects(post(both, quote), /Host write failed/);
  assert.deepEqual(state.writes, []);
  state.failHost = false;
  assert.equal((await post(both, quote)).code, 200);
});

test("a reversed guest credit restores the outstanding amount displayed for the new settlement", async t => {
  const { state, preview } = scenario(t);
  state.guest = [{ id: 12, type: "c", amount: "20.00" }];
  const event = { metadata: { side: "guest", credit_row: 12, debit_row: 13, amount_cents: 700 } };
  state.events = [event, event];
  assert.equal((await preview()).data.bookings[0].wallet_credit_cents, 700);
});

test("financial instructions require a fresh quote and reject client amounts and conflicting modes", () => {
  const base = { side: "host", reason: "Visit cancelled", settlement_mode: both };
  assert.ok(cancelOnlyBody.validate(base).error);
  assert.ok(cancelOnlyBody.validate({ ...base, settlement_quote: "bad" }).error);
  const reviewed = { ...base, settlement_quote: "a".repeat(64) };
  assert.equal(cancelOnlyBody.validate(reviewed).error, undefined);
  for (const extra of [{ automatic_credit: true }, { amount: 10 }, { settlement_mode: "none" }, { settlement_mode: "invalid" }]) {
    assert.ok(cancelOnlyBody.validate({ ...reviewed, ...extra }).error);
  }
});

test("shared friend code: checkout deposits never count as refunds and a sibling's host debit stays on its visit", async t => {
  const { state, preview } = scenario(t, { id: 95, booking_id: "50093B", sub_total: "12.25", total_price: "12.25" });
  state.guest = [{ id: 1418, amount: "12.25", description: "Sniffspace - Paypal Deposit, Receipt ID SSBR50001418" }];
  state.host = [{ id: 29, booking_id: "50093B", type: "d", amount: "9.00", description: "Refund for booking ID 50093B" }];
  state.links = [{ booking_row: 95 }, { booking_row: 99, action: "REFUND_RECORDED", metadata: { host: { row_id: 29, type: "d" } } }];
  const [row] = (await preview()).data.bookings;
  assert.equal(row.wallet_credit_cents, 1125);
  /* The sibling's $9.00 debit is not this visit's, and this visit's host holds nothing from it, so
     nothing is taken back (the old rule took 80% of $11.25 from money the host never had). */
  assert.equal(row.host_debit_cents, 0);
  assert.match(row.host_debit_note, /has not been paid/);
  state.host.push({ id: 30, booking_id: "50095", type: "c", amount: "7.25", description: "Booking id 50093B Completed" });
  assert.equal((await preview()).data.bookings[0].host_debit_cents, 725, "once this visit's own credit is on its own key, that is what comes back");
});

test("a host correction replaces the refunded amount and keeps both earlier ledger entries", async t => {
  const { state, preview } = scenario(t);
  state.host = [
    COMPLETION,
    { id: 33, type: "d", amount: "9.00", description: "Correction of transaction #31. Revised amount" },
    { id: 32, type: "c", amount: "16.00", description: "Reversal of transaction #31. Revised amount" },
    { id: 31, type: "d", amount: "16.00", description: "Sniffspace - Debit for Booking id # cancellation" },
  ];
  assert.equal((await preview()).data.bookings[0].host_debit_cents, 700);
});

test("missing payment data cannot be confirmed as a zero settlement", async t => {
  const missing = scenario(t, { total_price: null, sub_total: null });
  const result = await missing.preview();
  assert.equal(result.data.bookings[0].wallet_credit_cents, null);
  assert.match(result.data.bookings[0].guest_credit_note, /unavailable/);
  assert.equal(result.data.settlement_quotes[both], null);
  assert.equal((await missing.post(both, "a".repeat(64))).type, "settlement_unavailable");
  assert.deepEqual(missing.state.writes, []);
});

test("unattributed shared-code debits require review and still allow a guest-only settlement", async t => {
  const { state, preview, post } = scenario(t, { id: 95, booking_id: "50093B" });
  state.host = [{ id: 29, booking_id: "50093B", type: "d", amount: "9.00", description: "Refund" }];
  state.links = [{ booking_row: 95 }, { booking_row: 99 }];
  const { data } = await preview();
  assert.equal(data.bookings[0].host_debit_cents, null);
  assert.match(data.bookings[0].host_debit_note, /verified/);
  assert.equal(data.settlement_quotes[both], null);
  assert.equal((await post("guest_credit", data.settlement_quotes.guest_credit)).code, 200);
  assert.equal(state.writes.some(row => row.sql.startsWith("INSERT INTO dtm_transaction")), false);
});
