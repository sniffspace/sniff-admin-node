const test = require('node:test');
const assert = require('node:assert/strict');
const { guestTransactionsList } = require('../src/modules/finance/finance.validator');
const gateway = require('../src/services/gateway.service');
const { paymentForRecord } = require('../src/modules/bookings/bookings.payment');

test('the original guest ledger URL is accepted and its navigation parameter is stripped', () => {
  const result = guestTransactionsList.validate({ page: '1', per_page: '25', sort: 'id', order: 'desc', view: 'guest' });
  assert.equal(result.error, undefined);
  assert.equal(result.value.view, undefined);
  assert.ok(guestTransactionsList.validate({ view: 'other' }).error);
});

test('the popup displays only the charge returned for its own reference', async t => {
  t.mock.method(gateway, 'stripeConfigured', () => true);
  const get = t.mock.method(gateway, 'stripeGet', async () => ({ ok: true, body: { id: 'pi_Test', status: 'succeeded', amount: 1234, currency: 'aud' } }));
  const payment = { payment_method: 1, payment_intent: 'pi_Test' };
  const read = await paymentForRecord(payment, false);
  assert.deepEqual(read.amount, { value: '12.34', currency: 'AUD' });
  assert.equal(read.source, 'provider');
  get.mock.mockImplementation(async () => ({ ok: true, body: { id: 'pi_Other' } }));
  assert.equal((await paymentForRecord(payment, false)).source, 'booking');
});
