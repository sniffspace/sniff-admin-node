const { test } = require('node:test');
require('./_setup');
const assert = require('node:assert/strict');
const request = require('supertest');
const app = require('../src/bootstrap/app');
const { sequelize } = require('../src/bootstrap/database');
const coupon = require('../src/modules/coupons/coupons.helper');
const couponValidator = require('../src/modules/coupons/coupons.validator');
const alerts = require('../src/modules/space-alerts/space-alerts.helper');
const alertValidator = require('../src/modules/space-alerts/space-alerts.validator');
const { identity } = require('../src/services/identity.service');

test('coupon and space alert APIs are mounted and require an admin session', async () => {
  for (const path of ['/api/coupons', '/api/space-alerts']) {
    const response = await request(app).get(path);
    assert.equal(response.status, 401, path);
    assert.equal(response.body.success, '0');
  }
});

test('coupon and alert create endpoints require an admin session', async () => {
  for (const path of ['/api/coupons', '/api/space-alerts']) {
    const response = await request(app).post(path).send({});
    assert.equal(response.status, 401, path);
  }
});

test('coupon form refuses bad dates, percentage, empty selected scope and length boundary', () => {
  const valid = { coupon: 'A'.repeat(50), discount_liability: 1, coupen_type: 2, discount: 100,
    start_date: '2026-10-26', end_date: '2026-12-31', no_of_coupen_use: 0, no_of_coupen_use_user: 0,
    allUser: 1, allSpace: 1, users: [], spaces: [], status: 1 };
  assert.equal(couponValidator.create.validate(valid).error, undefined);
  for (const change of [
    { coupon: 'A'.repeat(51) }, { start_date: '2026-02-31' }, { end_date: '2026-10-25' },
    { discount: 100.01 }, { allUser: 0 }, { allSpace: 0 },
  ]) assert.ok(couponValidator.create.validate({ ...valid, ...change }).error, JSON.stringify(change));
  assert.equal(couponValidator.create.validate({ ...valid, allUser: 0, users: [42], allSpace: 0, spaces: [12] }).error, undefined);
});

test('coupon rows use only rule type 1 and derive the displayed status and exact usage count in SQL', async () => {
  const original = sequelize.query;
  const calls = [];
  try {
    sequelize.query = async (sql, options) => {
      calls.push({ sql, options });
      return sql.includes('COUNT(*) AS total FROM') ? [[{ total: 1 }]] : [[{ id: 42, coupon: 'SAVE20', rule_type: 1, discount_liability: 1, coupen_type: 2, discount: '20', start_date: '2026-01-01', end_date: '2026-12-31', no_of_coupen_use: 5, no_of_coupen_use_user: 2, allUser: 1, allSpace: 1, status: '1', totalused: 2 }]];
    };
    const result = await coupon.list({ search: 'SAVE', status: 'active' }, { sort: 'status', order: 'asc', limit: 25, offset: 0, page: 1, perPage: 25 });
    assert.equal(result.total, 1);
    assert.equal(result.rows[0].totalused, 2);
    assert.match(calls[0].sql, /d\.rule_type = 1/);
    assert.match(calls[0].sql, /book_again/);
    assert.match(calls[1].sql, /ORDER BY CASE WHEN/);
    assert.equal(calls[0].options.replacements.search0, '%SAVE%');
  } finally { sequelize.query = original; }
});

test('alert validation accepts whole distances and rejects zero, fractions and invalid coordinates', () => {
  const valid = { user_id: 42, alert_name: 'Near home', alert_address: '2000', postcode_distance: 40,
    postcode: '2000', suburb: 'Sydney', state: 'NSW', latitude: -33.8688, longitude: 151.2093 };
  assert.equal(alertValidator.create.validate(valid).error, undefined);
  for (const change of [{ postcode_distance: 0 }, { postcode_distance: 0.1 }, { postcode_distance: 1000 }, { latitude: 999 }, { longitude: 999 }, { alert_name: 'ab' }])
    assert.ok(alertValidator.create.validate({ ...valid, ...change }).error, JSON.stringify(change));
  assert.equal(alertValidator.create.validate({ ...valid, postcode_distance: '40.0' }).error, undefined);
});

test('alert search still searches stored fields when identity search is unavailable and masks the owner', async () => {
  const originalQuery = sequelize.query;
  const originalSearch = identity.search;
  const calls = [];
  try {
    identity.search = async () => ({ ok: false, reason: 'unavailable' });
    sequelize.query = async (sql, options) => {
      calls.push({ sql, options });
      return sql.includes('COUNT(*) AS total') ? [[{ total: 1 }]] : [[{ id: 7, user_id: 42, alert_name: 'Near work', alert_postcode: '2000', postcode_distance: '40', address: '2000', suburb: 'Sydney', state: 'NSW', firstname: 'Jo', lastname: '••••', email: '••••' }]];
    };
    const result = await alerts.list({ search: 'Near 2000', state: 'NSW' }, { sort: 'id', order: 'desc', limit: 25, offset: 0, page: 1, perPage: 25 }, false);
    assert.equal(result.rows[0].owner_name, 'Jo ••••');
    assert.equal(result.rows[0].owner_email, '••••');
    assert.equal(result.rows[0].identity, 'masked');
    assert.match(result.notice, /Identity search/);
    assert.match(calls[0].sql, /search0[\s\S]+AND[\s\S]+search1/);
    assert.equal(calls[0].options.replacements.search1, '%2000%');
  } finally { sequelize.query = originalQuery; identity.search = originalSearch; }
});
