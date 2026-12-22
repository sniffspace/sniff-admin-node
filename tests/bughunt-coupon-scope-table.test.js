const { test } = require('node:test');
require('./_setup');
const assert = require('node:assert/strict');
const { sequelize } = require('../src/bootstrap/database');
const coupon = require('../src/modules/coupons/coupons.helper');
const log = require('../src/helpers/log.helper');

/* A coupon limited to chosen spaces is checked against the spaces table. The table is dtm_spaces; asking a table
   that does not exist makes MySQL fail, and the admin saw "Something went wrong" on every such save. */
const REAL_TABLES = new Set(['dtm_user', 'dtm_spaces', 'dtm_discount', 'dtm_gift_card', 'dtm_discount_users', 'dtm_discount_space']);

test('saving a coupon limited to chosen spaces checks the real spaces table', async () => {
  const originalQuery = sequelize.query;
  const originalTransaction = sequelize.transaction;
  const originalActivity = log.writeActivity;
  const seen = [];
  try {
    log.writeActivity = async () => {};
    sequelize.transaction = async (work) => {
      const tx = { commit: async () => {} };
      return typeof work === 'function' ? work(tx) : tx;
    };
    sequelize.query = async (sql) => {
      for (const table of sql.match(/\b(?:FROM|INTO|UPDATE)\s+(dtm_\w+)/gi) || []) {
        const name = table.split(/\s+/)[1];
        seen.push(name);
        if (!REAL_TABLES.has(name)) throw new Error(`Table '${name}' doesn't exist`);
      }
      if (/GET_LOCK/.test(sql)) return [[{ got: 1 }]];
      if (/INSERT INTO dtm_discount \(/.test(sql)) return [9, 1];
      if (/FROM dtm_spaces WHERE id IN/.test(sql)) return [[{ id: 12 }]];
      return [[]];
    };
    const result = await coupon.save(null, {
      coupon: 'SPACEONLY', discount_liability: 1, coupen_type: 2, discount: 10, start_date: '2026-12-01', end_date: '2026-12-31',
      no_of_coupen_use: 0, no_of_coupen_use_user: 0, allUser: 1, allSpace: 0, users: [], spaces: [12], status: 1,
    }, { id: 1, user: { id: 1 } });
    assert.equal(result.status, '1', result.message);
    assert.ok(seen.includes('dtm_spaces'));
  } finally {
    sequelize.query = originalQuery;
    sequelize.transaction = originalTransaction;
    log.writeActivity = originalActivity;
  }
});
