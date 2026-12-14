const test = require('node:test');
const assert = require('node:assert/strict');
const { sequelize } = require('../src/bootstrap/database');
const helper = require('../src/modules/pages/pages.helper');

test('a new unpublished block page appears first in the main Pages directory with its editable key', async t => {
  const key = 'd34c47cd-11d2-459c-bbc6-e463bb555ab2';
  t.mock.method(sequelize, 'query', async sql => {
    if (sql.includes('page_directory') && sql.includes('AS total')) return [[{ total: 1 }]];
    if (sql.includes('page_directory')) return [[{screen_key:key, main_id:19, page_name:'Garden walks', page_path:'/garden-walks', page_group:'Content pages', editor:'blocks', position:-19, main_state:'unpublished', live_version:0, draft_id:21, draft_version:1, draft_updated_date:'2026-12-11 09:00:00'}]];
    return [[]];
  });
  const result = await helper.list({search:'Garden walks'}, {page:1, perPage:25, offset:0, limit:25, sort:'position', order:'asc'}, {includeBlocks:true});
  assert.equal(result.data.total, 1);
  assert.deepEqual(result.data.rows.map(p=>[p.key,p.status,p.path,p.editor]), [[key,'draft','/garden-walks','blocks']]);
});
