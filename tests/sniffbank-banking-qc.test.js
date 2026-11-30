const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { queries } = require('../src/modules/bookings/bookings.queries');
const gateway = require('../src/services/gateway.service');

test('booking trace keeps stored money separate from provider evidence and never invents bank proof', async () => {
  const one = mock.method(queries, 'one', async () => ({
    id: 17, booking_id: '500017', user_id: 4, space_owner_id: 8, booking_status: '4',
    payment_method: '1', payment_intent: 'pi_test_17', total_price: '102.50',
    discountamout: '0.00', service_fee: '2.50', sniffspace_fee: '15.00',
    paid_from_wallet: '0.00', paid_from_other: '102.50', is_deleted: 0,
  }));
  const wallet = mock.method(queries, 'wallet', async () => []);
  const hostLedger = mock.method(queries, 'hostLedger', async () => [{ id: 19, userid: 8, type: 'c', amount: '85.00', balance: '85.00', is_paid: '0' }]);
  const fee = mock.method(gateway, 'feeForBooking', async () => ({ ok: true, provider: 'stripe', fee_cents: 220, gross_cents: 10250, source: 'stripe_payment', reference: 'ch_test_17' }));
  try {
    const banking = require('../src/modules/finance/finance.banking');
    const result = await banking.bookingTrace(17, true);
    assert.equal(result.status, '1');
    assert.equal(result.data.booking.stored_total_cents, 10250);
    assert.equal(result.data.host_rows[0].amount_cents, 8500);
    assert.equal(result.data.provider.fee_cents, 220);
    assert.equal(result.data.provider.reference, 'ch_test_17');
    assert.equal(result.data.bank.status, 'unverified');
    assert.equal(result.data.journal.status, 'unavailable');
    assert.equal(one.mock.callCount(), 1);
    assert.equal(wallet.mock.callCount(), 1);
    assert.equal(hostLedger.mock.callCount(), 1);
    assert.equal(fee.mock.callCount(), 1);
  } finally {
    one.mock.restore(); wallet.mock.restore(); hostLedger.mock.restore(); fee.mock.restore();
  }
});

test('booking trace reports missing provider evidence without calling the provider by default', async () => {
  const one = mock.method(queries, 'one', async () => ({ id: 18, booking_id: '500018', user_id: 4, space_owner_id: 8, payment_method: '0', total_price: '25.00', paid_from_other: '25.00', is_deleted: 0 }));
  const wallet = mock.method(queries, 'wallet', async () => []);
  const hostLedger = mock.method(queries, 'hostLedger', async () => []);
  const fee = mock.method(gateway, 'feeForBooking', async () => { throw new Error('provider should not be called'); });
  try {
    const result = await require('../src/modules/finance/finance.banking').bookingTrace(18, false);
    assert.equal(result.data.provider.status, 'not_checked');
    assert.equal(result.data.bank.status, 'unverified');
    assert.equal(fee.mock.callCount(), 0);
  } finally {
    one.mock.restore(); wallet.mock.restore(); hostLedger.mock.restore(); fee.mock.restore();
  }
});

test('booking trace returns not found without requesting wallet or provider data', async () => {
  const one = mock.method(queries, 'one', async () => null);
  const wallet = mock.method(queries, 'wallet', async () => { throw new Error('wallet should not be queried'); });
  const fee = mock.method(gateway, 'feeForBooking', async () => { throw new Error('provider should not be called'); });
  try {
    const result = await require('../src/modules/finance/finance.banking').bookingTrace(999, true);
    assert.equal(result.code, 404);
    assert.equal(wallet.mock.callCount(), 0);
    assert.equal(fee.mock.callCount(), 0);
  } finally { one.mock.restore(); wallet.mock.restore(); fee.mock.restore(); }
});
