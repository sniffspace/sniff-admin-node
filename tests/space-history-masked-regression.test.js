const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sequelize } = require('../src/bootstrap/database');
const history = require('../src/modules/spaces/spaces.history');

test('the default masked space history returns the selected space and includes bulk edits in Edited', async (t) => {
  const seen = [];
  t.mock.method(sequelize, 'query', async (sql, { replacements }) => {
    assert.equal(replacements.spaceId, 565);
    if (sql.includes('FROM dtm_spaces')) return [[{ id: 565, space_id: 500565 }]];
    seen.push(sql);
    if (sql.includes('COUNT(*)')) return [[{ n: 1 }]];
    return [[{ id: 31, action: 'BULK_UPDATE', actor_role: 'host', firstname: 'Casey', masked_lastname: 'G***' }]];
  });
  const result = await history.list(565, { page: 1, per_page: 25, source: 'app', action: 'UPDATE' }, false);
  assert.equal(result.code, 200);
  assert.equal(result.data.notice, null);
  assert.equal(result.data.rows[0].who.name, 'Casey G***');
  assert.equal(result.data.rows[0].action_label, 'Edited');
  assert.ok(seen.every(sql => sql.includes('l.action IN (:actions)')));
});
