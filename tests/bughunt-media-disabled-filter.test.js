const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sequelize } = require('../src/bootstrap/database');
const media = require('../src/modules/media/media.helper');

test('the Disabled filter also finds items that never had a status, which the list shows as disabled', async (t) => {
  const seen = [];
  t.mock.method(sequelize, 'query', async (sql) => { seen.push(sql); return sql.includes('COUNT(') ? [[{ n: 0, total: 0 }]] : [[]]; });
  await media.list({ status: 'disabled' }, { sort: 'id', order: 'desc', limit: 25, offset: 0, page: 1, perPage: 25 });
  const filtered = seen.filter((sql) => /WHERE/.test(sql) && /status/.test(sql.split('WHERE')[1]));
  assert.ok(filtered.length > 0);
  for (const sql of filtered) assert.match(sql, /\(status IS NULL OR status <> '1'\)/);
});
