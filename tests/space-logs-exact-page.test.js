const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sequelize } = require('../src/bootstrap/database');
const logs = require('../src/modules/spaces/spaces.logs');

test('the first and last space-log pages carry the same exact filtered count', async t => {
  const ids = Array.from({ length: 63 }, (_, i) => 100 - i);
  const reads = [];
  t.mock.method(sequelize, 'query', async (sql, { replacements: r }) => {
    reads.push(sql);
    const rows = ids.slice(r.offset, r.offset + r.limit).map(id => ({ id, matching_total: ids.length }));
    return [rows.length ? rows : [{ id: null, matching_total: ids.length }], []];
  });
  for (const [page, expected] of [[1, 25], [3, 13], [4, 0]]) {
    const result = await logs.list({ page, per_page: 25, date: '2026-11-02' });
    assert.equal(result.data.total, 63);
    assert.equal(result.data.total_pages, 3);
    assert.equal(result.data.rows.length, expected);
  }
  assert.equal(reads.length, 3);
  assert.match(reads[0], /COUNT\(\*\)/i);
  assert.equal(reads[0].match(/created_date >= :from/g).length, 2);
});
