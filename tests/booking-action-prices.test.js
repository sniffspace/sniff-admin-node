const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sequelize } = require('../src/bootstrap/database');
const cancellation = require('../src/modules/bookings/bookings.cancel');
const { queries } = require('../src/modules/bookings/bookings.queries');
const settlement = require('../src/modules/bookings/bookings.settlement');
const refund = require('../src/modules/bookings/bookings.refundbooking');
const { cancelOnlyBody } = require('../src/modules/bookings/bookings.validator');

test('automatic cancellation credit requires an explicit boolean opt-in', () => {
  const body = { side: 'guest', reason: 'Guest request' };
  assert.equal(cancelOnlyBody.validate(body).value.automatic_credit, false);
  for (const value of [true, false]) {
    assert.equal(cancelOnlyBody.validate({ ...body, automatic_credit: value }).error, undefined);
  }
  for (const value of ['false', 'true', 1, null]) {
    assert.ok(cancelOnlyBody.validate({ ...body, automatic_credit: value }).error);
  }
});

test('refund preview prices each linked visit independently, deducts previous ledger movements and carries each visit\'s actual profit', async t => {
  const main = { id: 17, booking_id: '50017', user_id: 2, space_owner_id: 8, booking_status: '1', total_price: 21, sub_total: 21, service_fee: 1, sniffspace_fee: 4 };
  const friend = { ...main, id: 18, booking_id: '50017B', ref_id: 17, user_id: 3, total_price: 6, sub_total: 6, sniffspace_fee: 1 };
  t.mock.method(cancellation, 'loadBooking', async () => main);
  t.mock.method(cancellation, 'childrenOf', async () => [friend]);
  const dogRead = t.mock.method(queries, 'priceDogs', async ids => {
    assert.deepEqual(ids, [17, 50017, 18]);
    return [{ booking_id: 18, dog_name: 'Fern', dog_cost: 5 }, { booking_id: 50017, dog_name: 'Tilly', dog_cost: 20 }];
  });
  /* The popup's price summary shows the actual profit, as the booking page does (owner, 23 Dec 2026): the parent
     was paid by card with a synced fee, the friend's visit went through no payment provider. */
  const chargeRead = t.mock.method(queries, 'providerCharge', async id => (id === 17 ? { external_cents: 2100, fee_cents: 71 } : { external_cents: 0, fee_cents: null }));
  t.mock.method(settlement, 'posted', async b => ({ netCredited: b.id === 17 ? 700 : 0, credits: [], hostDebits: new Set() }));
  t.mock.method(sequelize, 'query', async (sql, options = {}) => {
    if (/SELECT id, balance/.test(sql)) return [[{ id: 9, balance: '10.00' }]];
    /* The parent's host was paid its $16.00 share by the completion cron; a host debit can only take back what was paid. */
    if (/SELECT id, type, amount, description/.test(sql)) return [(options.replacements?.keys || []).includes('50017') ? [{ id: 3, type: 'c', amount: '16.00', description: 'Booking id 50017 Completed', booking_id: '50017' }] : []];
    throw new Error('Unexpected refund preview query');
  });
  const result = await refund.preview(main.id);
  assert.equal(result.code, 200);
  assert.equal(dogRead.mock.callCount(), 1);
  const [parent, linked] = result.data.bookings;
  assert.equal(parent.price_summary.rows[0].label, 'Tilly');
  assert.equal(parent.price_summary.total_cents, 2100);
  assert.equal(parent.price_summary.host_earnings_cents, 1600);
  assert.equal(parent.price_summary.platform_fees.total_cents, 500);
  assert.equal(parent.guest.amount, 1300);
  assert.equal(parent.host.amount, 1600);
  assert.equal(linked.price_summary.rows[0].label, 'Fern');
  assert.equal(linked.price_summary.total_cents, 600);
  assert.equal(linked.guest.amount, 500);
  assert.deepEqual(parent.price_summary.profit, { state: 'synced', provider_fee_cents: 71, profit_cents: 429 });
  assert.deepEqual(linked.price_summary.profit, { state: 'none', provider_fee_cents: 0, profit_cents: 200 });
  assert.deepEqual(chargeRead.mock.calls.map(call => call.arguments[0]).sort(), [17, 18]);
});
