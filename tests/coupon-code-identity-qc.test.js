const { test } = require('node:test');
require('./_setup');
const assert = require('node:assert/strict');
const coupon = require('../src/modules/coupons/coupons.helper');
const { sequelize } = require('../src/bootstrap/database');

const row = { id: 42, coupon: 'SAVE20', discount_liability: 1, coupen_type: 2, discount: 20,
  start_date: '2026-01-01', end_date: '2026-12-31', no_of_coupen_use: 0,
  no_of_coupen_use_user: 0, allUser: 1, allSpace: 1, status: '1', totalused: 0 };

test('coupon list keeps full code in SQL search but masks it in the response until reveal', async () => {
  const original = sequelize.query;
  const calls = [];
  try {
    sequelize.query = async (sql, options) => {
      calls.push({ sql, options });
      return sql.includes('COUNT(*) AS total FROM') ? [[{ total: 1 }]] : [[row]];
    };
    const paging = { sort: 'coupon', order: 'asc', page: 1, perPage: 25, limit: 25, offset: 0 };
    const hidden = await coupon.list({ search: 'SAVE20' }, paging, false);
    assert.equal(hidden.rows[0].coupon, '•••• VE20');
    assert.equal(hidden.rows[0].identity, 'masked');
    assert.equal(calls[0].options.replacements.search0, '%SAVE20%');
    const shown = await coupon.list({ search: 'SAVE20' }, paging, true);
    assert.equal(shown.rows[0].coupon, 'SAVE20');
    assert.equal(shown.rows[0].identity, 'revealed');
  } finally { sequelize.query = original; }
});

test('coupon detail hides code while locked and reveals it after access', async () => {
  const original = sequelize.query;
  try {
    sequelize.query = async (sql) => {
      if (sql.includes('FROM dtm_discount d')) return [[row]];
      return [[]];
    };
    assert.equal((await coupon.one(42, false)).data.coupon, '•••• VE20');
    assert.equal((await coupon.one(42, true)).data.coupon, 'SAVE20');
  } finally { sequelize.query = original; }
});
