const { test } = require('node:test');
require('./_setup');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');
const request = require('supertest');
const app = require('../src/bootstrap/app');
const fakeDb = require('./_fake-db');
const laravel = require('../src/services/laravel.service');
const access = require('../src/services/identity-access.service');
const { unlock } = require('./_identity-access');
const { GiftCard } = require('../src/models');
const { GiftHistory } = require('../src/models');
const { sequelize } = require('../src/bootstrap/database');
const service = require('../src/modules/gift-cards/gift-cards.helper');
const validator = require('../src/modules/gift-cards/gift-cards.validator');

const card = {
  id: 42, coupen_code: 'SNIFF-ABCD-EF12-3456', price: '25.50', used_balance: 5.25,
  from_first_name: 'Jo', from_last_name: 'O’Brien', from_email: 'jo@example.test',
  to_first_name: 'Ava', to_last_name: 'Smith', to_email: 'ava@example.test',
  transaction_id: 'ADMIN:receipt-42', message: 'Happy birthday Ava',
  created: '2026-10-26', expire_date: '2029-10-26', scheduled_date: null, sent_at: null,
};
const paging = (sort) => ({ sort, order: 'asc', limit: 20, offset: 0, page: 1, perPage: 20 });

test('masked gift card list keeps search and filters active without leaking code or person details', async () => {
  const old = GiftCard.findAndCountAll;
  let options;
  try {
    GiftCard.findAndCountAll = async (query) => { options = query; return { rows: [card], count: 1 }; };
    const hidden = await service.list({ search: 'Ava', status: 'available' }, paging('id'), false);
    assert.equal(hidden.total, 1);
    assert.equal(hidden.rows[0].coupen_code, '•••• 3456');
    assert.equal(hidden.rows[0].from_last_name, '••••');
    assert.equal(hidden.rows[0].to_last_name, '••••');
    assert.equal(hidden.rows[0].from_email, '••••');
    assert.equal(hidden.rows[0].to_email, '••••');
    assert.equal(hidden.rows[0].transaction_id, '••••');
    assert.equal(hidden.rows[0].message, '••••');
    assert.equal(hidden.rows[0].remaining_cents, 2025);
    assert.equal(hidden.rows[0].identity, 'masked');
    assert.ok(options.where[Op.or].some((part) => part.attribute?.fn === 'LOWER' && part.logic?.[Op.like] === '%ava%'));
    const shown = await service.list({ search: 'Ava', status: 'available' }, paging('id'), true);
    assert.equal(shown.rows[0].coupen_code, card.coupen_code);
    assert.equal(shown.rows[0].to_email, card.to_email);
    assert.equal(shown.rows[0].identity, 'revealed');
  } finally { GiftCard.findAndCountAll = old; }
});

test('every visible gift card data column has a deterministic server sort', async () => {
  const old = GiftCard.findAndCountAll;
  const seen = new Map();
  try {
    let sortBeingChecked;
    GiftCard.findAndCountAll = async (query) => { seen.set(sortBeingChecked, query.order); return { rows: [], count: 0 }; };
    const firstColumn = {
      id: /id/i, coupen_code: /coupen_code/i, to_first_name: /to_first_name/i,
      from_first_name: /from_first_name/i, created: /created/i, expire_date: /expire_date/i,
      price_cents: /price/i, remaining_cents: /used_balance/i, status: /CASE/i,
    };
    for (const sort of ['id', 'coupen_code', 'to_first_name', 'from_first_name', 'created', 'expire_date', 'price_cents', 'remaining_cents', 'status']) {
      sortBeingChecked = sort;
      const order = await service.list({}, paging(sort), false);
      assert.equal(order.total, 0);
      assert.ok(seen.has(sort), `${sort} must reach a server-side order`);
      assert.equal(seen.get(sort)[0][1], 'ASC', sort);
      assert.match(String(seen.get(sort)[0][0]?.val ?? seen.get(sort)[0][0]), firstColumn[sort], sort);
      assert.ok(seen.get(sort).some(([column]) => column === 'id'), `${sort} needs an ID tie-breaker`);
      if (sort === 'status') assert.match(String(seen.get(sort)[0][0].val), /\$today/);
    }
  } finally { GiftCard.findAndCountAll = old; }
});

test('history pages show signed use and restore, link only this card’s bookings, and flag balance mismatch', async () => {
  const old = { card: GiftCard.findByPk, history: GiftHistory.findAndCountAll, sum: GiftHistory.sum, query: sequelize.query };
  const queries = [];
  try {
    GiftCard.findByPk = async () => card;
    GiftHistory.findAndCountAll = async ({ limit, offset }) => {
      assert.equal(limit, 2);
      assert.equal(offset, 2);
      return { count: 4, rows: [
        { id: 8, gift_id: 42, description: '123', used_amount: -4.25, created: '2026-10-27' },
        { id: 7, gift_id: 42, description: '124', used_amount: 7.5, created: '2026-10-26' },
      ] };
    };
    GiftHistory.sum = async () => 5.00;
    sequelize.query = async (sql, options) => {
      queries.push({ sql, options });
      if (sql.includes('COUNT(*)')) return [[{ n: 2 }]];
      return [[{ id: 123, booking_id: '500123', discount_id: 42, discount_type: 'giftcard' }]];
    };
    const result = await service.one(42, { page: 2, perPage: 2 }, false);
    assert.equal(result.status, '1');
    assert.equal(result.data.coupen_code, '•••• 3456');
    assert.equal(result.data.history_total, 4);
    assert.equal(result.data.history_page, 2);
    assert.equal(result.data.history[0].kind, 'restore');
    assert.equal(result.data.history[0].change_cents, 425);
    assert.equal(result.data.history[0].booking_id, 123);
    assert.equal(result.data.history[0].booking_code, '500123');
    assert.equal(result.data.history[1].kind, 'use');
    assert.equal(result.data.history[1].change_cents, -750);
    assert.equal(result.data.history[1].booking_id, null);
    assert.equal(result.data.history[1].link_status, 'missing');
    assert.equal(result.data.history_mismatch_cents, 25);
    assert.ok(queries.some((q) => q.options?.replacements?.id === 42));
  } finally {
    GiftCard.findByPk = old.card; GiftHistory.findAndCountAll = old.history;
    GiftHistory.sum = old.sum; sequelize.query = old.query;
  }
});

test('admin issue follows the new app’s name, mobile and code rules', () => {
  const body = {
    from_first_name: 'Jo', from_last_name: 'O’Brien', from_email: 'jo@example.com', from_number: '0412345678',
    to_first_name: 'Ava', to_last_name: 'Smith', to_email: 'ava@example.com',
    occasion: '', message: '', price: 25.5, payment_reference: 'paid-42', scheduled_date: null,
  };
  assert.equal(validator.create.validate(body).error, undefined);
  assert.equal(validator.create.validate({ ...body, from_first_name: 'A'.repeat(50) }).error, undefined);
  assert.ok(validator.create.validate({ ...body, from_first_name: 'A'.repeat(51) }).error);
  for (const mobile of ['', '412345678', '04123456789', 'not-a-mobile']) {
    assert.ok(validator.create.validate({ ...body, from_number: mobile }).error, mobile);
  }
  for (let n = 0; n < 100; n += 1) {
    assert.match(service.rules.generateCode(), /^SNIFF-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}(?:-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}){2}$/);
  }
});

test('masked-state search matches every word, any case, across code and people while preserving filters', async () => {
  const old = GiftCard.findAndCountAll;
  let options;
  try {
    GiftCard.findAndCountAll = async (query) => { options = query; return { rows: [], count: 0 }; };
    await service.list({ search: '  AVA   jo%  ', status: 'expired', created_from: '2026-01-01' }, paging('id'), false);
    assert.equal(options.where[Op.and].length, 2);
    assert.ok(options.where[Op.and].every((word) => word[Op.or].length >= 7));
    assert.equal(options.where[Op.and][0][Op.or][0].attribute?.fn, 'LOWER');
    assert.equal(options.where[Op.and][1][Op.or][0].logic?.[Op.like], '%jo\\%%');
    assert.ok(options.where.created);
    assert.ok(options.where.expire_date);
  } finally { GiftCard.findAndCountAll = old; }
});

test('available, partly used and used filters do not replace masked-state search clauses', async () => {
  const old = GiftCard.findAndCountAll;
  const seen = {};
  try {
    let current;
    GiftCard.findAndCountAll = async (query) => { seen[current] = query.where; return { rows: [], count: 0 }; };
    for (const status of ['available', 'partly_used', 'used']) {
      current = status;
      await service.list({ search: 'ava jo', status }, paging('id'), false);
      const and = seen[status][Op.and];
      assert.ok(and.length >= 3, `${status} must retain both search words and its status rule`);
      assert.ok(and[0][Op.or]);
      assert.ok(and[1][Op.or]);
    }
  } finally { GiftCard.findAndCountAll = old; }
});

test('expiry only extends and a sent card cannot change its delivery date or people', () => {
  const issued = { ...card, created: '2026-10-26', expire_date: '2029-10-26', scheduled_date: '2026-11-01' };
  const check = service.rules.checkEditDates;
  assert.equal(check(issued, { expire_date: '2030-10-26', scheduled_date: '2026-12-01' }, '2026-10-26'), null);
  assert.match(check(issued, { expire_date: '2029-10-25' }, '2026-10-26'), /extend/i);
  assert.match(check(issued, { scheduled_date: '2026-10-25' }, '2026-10-26'), /later/i);
  assert.match(check(issued, { scheduled_date: '2030-01-01' }, '2026-10-26'), /before.*expire/i);
  assert.equal(check({ ...issued, sent_at: '2026-10-27' }, { expire_date: '2030-10-26' }, '2026-10-27'), null);
  assert.match(check({ ...issued, sent_at: '2026-10-27' }, { scheduled_date: '2026-12-01' }, '2026-10-27'), /sent/i);
  assert.match(check({ ...issued, sent_at: '2026-10-27' }, { to_email: 'new@example.com' }, '2026-10-27'), /sent/i);
  assert.equal(validator.edit.validate({ expire_date: '2030-10-26' }).error, undefined);
  assert.ok(validator.edit.validate({ expire_date: '2030-02-30' }).error);
});

test('list and detail stay masked until the admin’s access code, while editing is denied', async () => {
  const old = { check: laravel.checkEmailPassword, list: service.list, one: service.one, edit: service.edit };
  access._reset();
  const db = fakeDb.install({ Roll: [{ id: 1, name: 'Administrator', access_level: 'all', access_type: 'all' }], ModuleAction: [], RollAction: [],
    User: [{ id: 1, firstname: 'Admin', lastname: 'A***', email: 'a***@example.com', roll_id: 1, active: '1', is_deleted: '0', is_2fa_enable: '0', emailverification: '1' }] });
  let editCalls = 0;
  try {
    laravel.checkEmailPassword = async () => ({ result: 'valid', user: { id: 1, email: 'admin@example.com', lastname: 'Admin' } });
    service.list = async (_q, _paging, revealed) => ({ rows: [{ id: 42, identity: revealed ? 'revealed' : 'masked' }], total: 1, page: 1, perPage: 20 });
    service.one = async (_id, _paging, revealed) => ({ status: '1', code: 200, message: 'Gift card', type: 'gift_card', data: { id: 42, identity: revealed ? 'revealed' : 'masked' } });
    service.edit = async () => { editCalls += 1; return { status: '1', code: 200, message: 'Saved', type: 'gift_card', data: { id: 42 } }; };
    const signIn = await request(app).post('/api/auth/sign-in').send({ email: 'admin@example.com', password: 'pw' });
    assert.equal(signIn.status, 200, signIn.body.message);
    const token = signIn.body.data.token;
    const auth = { Authorization: `Bearer ${token}` };
    const hiddenList = await request(app).get('/api/gift-cards?search=ava&status=available').set(auth);
    const hiddenDetail = await request(app).get('/api/gift-cards/42').set(auth);
    assert.equal(hiddenList.body.data.rows[0].identity, 'masked');
    assert.equal(hiddenDetail.body.data.identity, 'masked');
    const denied = await request(app).put('/api/gift-cards/42').set(auth).send({ expire_date: '2030-10-26' });
    assert.equal(denied.status, 403);
    assert.equal(editCalls, 0);
    unlock(token);
    const shown = await request(app).get('/api/gift-cards/42').set(auth);
    assert.equal(shown.body.data.identity, 'revealed');
  } finally {
    laravel.checkEmailPassword = old.check; service.list = old.list; service.one = old.one; service.edit = old.edit;
    db.restore(); access._reset();
  }
});
