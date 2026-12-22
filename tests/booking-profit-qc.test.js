const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const { priceSummary } = require("../src/modules/bookings/bookings.pricesummary");
const { queries } = require("../src/modules/bookings/bookings.queries");

/* Client, 22 Dec 2026: under the price summary show the actual profit:
   (SniffSpace fees + service fees) less the payment provider's charges. */

const BOOKING = { id: 100, booking_id: "500100", total_price: "23.50", service_fee: "1.00", sniffspace_fee: "4.50", dog_fee: "0.00", checkin_time: "11:00 AM", checkout_time: "11:30 AM" };
const DOGS = [{ dog_name: "Bella", dog_cost: "22.50" }];

test("the profit is the commission plus the guest booking fee, less what the provider charged", () => {
  const summary = priceSummary(BOOKING, DOGS, { external_cents: 2350, fee_cents: 71 });
  assert.equal(summary.platform_fees.total_cents, 550);
  assert.deepEqual(summary.profit, { state: "synced", provider_fee_cents: 71, profit_cents: 479 });
});

test("a provider charge larger than the fees gives a loss, never a hidden zero", () => {
  const summary = priceSummary({ ...BOOKING, sniffspace_fee: "0.10", service_fee: "0.00" }, DOGS, { external_cents: 2350, fee_cents: 71 });
  assert.deepEqual(summary.profit, { state: "synced", provider_fee_cents: 71, profit_cents: -61 });
});

test("a booking paid without a card or PayPal has no provider charge, so the profit is the fees", () => {
  const summary = priceSummary(BOOKING, DOGS, { external_cents: 0, fee_cents: null });
  assert.deepEqual(summary.profit, { state: "none", provider_fee_cents: 0, profit_cents: 550 });
});

test("a card payment whose fee is not synced yet shows no profit, never a guess", () => {
  const summary = priceSummary(BOOKING, DOGS, { external_cents: 2350, fee_cents: null });
  assert.deepEqual(summary.profit, { state: "pending", provider_fee_cents: null, profit_cents: null });
});

test("a database without the payment-fee fields says the charge is unavailable", () => {
  const summary = priceSummary(BOOKING, DOGS, null);
  assert.deepEqual(summary.profit, { state: "unavailable", provider_fee_cents: null, profit_cents: null });
});

test("the refund and credit popups ask for no profit and get none", () => {
  assert.equal(Object.hasOwn(priceSummary(BOOKING, DOGS), "profit"), false);
});

test("the provider charge is read only when the sync recorded it for this exact payment", async (t) => {
  let seen = "";
  t.mock.method(sequelize, "query", async (sql, options) => {
    seen = sql;
    assert.deepEqual(options.replacements, { id: 100 });
    return [[{ external_cents: "2350", fee_cents: "71" }]];
  });
  assert.deepEqual(await queries.providerCharge(100), { external_cents: 2350, fee_cents: 71 });
  assert.match(seen, /b\.ss_sync_status = 'synced'/);
  assert.match(seen, /WHERE b\.id = :id/);
});

test("a fee the sync has not recorded comes back as unknown, and a missing booking as nothing", async (t) => {
  const answers = [[[{ external_cents: "2350", fee_cents: null }]], [[]]];
  t.mock.method(sequelize, "query", async () => answers.shift());
  assert.deepEqual(await queries.providerCharge(100), { external_cents: 2350, fee_cents: null });
  assert.equal(await queries.providerCharge(999), null);
});

test("a database without the payment-fee fields answers nothing instead of failing the booking page", async (t) => {
  t.mock.method(sequelize, "query", async () => { throw Object.assign(new Error("Unknown column 'b.ss_sync_status' in 'field list'"), { original: { code: "ER_BAD_FIELD_ERROR" } }); });
  assert.equal(await queries.providerCharge(100), null);
});

test("any other database fault is not swallowed", async (t) => {
  t.mock.method(sequelize, "query", async () => { throw Object.assign(new Error("Connection lost"), { original: { code: "PROTOCOL_CONNECTION_LOST" } }); });
  await assert.rejects(() => queries.providerCharge(100), /Connection lost/);
});

test("the booking record's own read carries the provider charge on its row", async (t) => {
  t.mock.method(sequelize, "query", async (sql) => (/ss_fee_cents/.test(sql) ? [[{ external_cents: "2350", fee_cents: "71" }]] : [[{ id: 100, booking_id: "500100" }]]));
  const row = await queries.one(100);
  assert.equal(row.booking_id, "500100");
  assert.deepEqual(row.provider_charge, { external_cents: 2350, fee_cents: 71 });
});

test("a booking that does not exist is still nothing", async (t) => {
  t.mock.method(sequelize, "query", async () => [[]]);
  assert.equal(await queries.one(999), null);
});
