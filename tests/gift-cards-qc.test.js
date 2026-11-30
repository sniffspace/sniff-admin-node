const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rules } = require('../src/modules/gift-cards/gift-cards.helper');
const validator = require('../src/modules/gift-cards/gift-cards.validator');
const request = require('supertest');
const app = require('../src/bootstrap/app');

test('remaining value is exact cents and cannot become negative', () => {
  assert.equal(rules.remainingCents({ price: '25.50', used_balance: '5.25' }), 2025);
  assert.equal(rules.remainingCents({ price: '25.50', used_balance: '30' }), 0);
});

test('only newly admin-issued, unsent, unused and unreferenced cards may be deleted', () => {
  const card = { id: 42, sent_at: null, used_balance: '0', transaction_id: 'ADMIN:external-42' };
  assert.equal(rules.canDelete(card, { history: 0, bookings: 0, adminIssued: true }), true);
  assert.equal(rules.canDelete({ ...card, used_balance: '0.01' }, { history: 0, bookings: 0, adminIssued: true }), false);
  assert.equal(rules.canDelete({ ...card, sent_at: '2026-10-26' }, { history: 0, bookings: 0, adminIssued: true }), false);
  assert.equal(rules.canDelete(card, { history: 1, bookings: 0, adminIssued: true }), false);
  assert.equal(rules.canDelete(card, { history: 0, bookings: 1, adminIssued: true }), false);
  assert.equal(rules.canDelete(card, { history: 0, bookings: 0, adminIssued: false }), false);
});

test('admin-issued cards expire after three Sydney calendar years, matching the app', () => {
  assert.equal(rules.expiryDay('2026-10-26'), '2029-10-26');
  assert.equal(rules.expiryDay('2024-02-29'), '2027-03-01');
});

test('issue validation mirrors existing limits and refuses extra money fields', () => {
  const body = { from_first_name: 'Jo', from_last_name: 'O’Brien', from_email: 'jo@example.com', from_number: '0412345678', to_first_name: 'Ava', to_last_name: 'Smith', to_email: 'ava@example.com', occasion: '', message: '', price: 25.5, payment_reference: 'paid-42', scheduled_date: null };
  assert.equal(validator.create.validate(body).error, undefined);
  for (const [field, value] of [['price', 0], ['price', -1], ['price', 100000], ['price', 0.001], ['from_first_name', 'A'.repeat(101)], ['to_email', 'a'.repeat(250) + '@b.test'], ['message', '<script>'], ['payment_reference', 'x'.repeat(195)], ['used_balance', 0]]) {
    const result = validator.create.validate({ ...body, [field]: value });
    assert.ok(result.error, `${field} ${String(value).slice(0, 20)} must be rejected`);
  }
  assert.equal(validator.create.validate({ ...body, price: 0.01 }).error, undefined);
  assert.equal(validator.create.validate({ ...body, price: 99999.99 }).error, undefined);
});

test('gift card endpoints require an admin session', async () => {
  for (const [method, path, body] of [
    ['get', '/api/gift-cards'], ['get', '/api/gift-cards/1'], ['post', '/api/gift-cards', {}], ['put', '/api/gift-cards/1', {}], ['post', '/api/gift-cards/1/delete', {}],
  ]) {
    const res = await request(app)[method](path).send(body);
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.equal(res.body.success, '0');
  }
});

test('gift card code is masked until the same real-data access window opens', () => {
  assert.equal(rules.maskCode('SNIFF-ABCD-EF12-3456'), '•••• 3456');
  assert.equal(rules.maskCode('123456'), '•••• 3456');
});
