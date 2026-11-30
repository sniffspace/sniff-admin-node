const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildWhere } = require('../src/modules/spaces/spaces.queries');
const { searchField } = require('../src/helpers/pagination.helper');

test('a mixed-case space phrase binds once across eight fields, with numeric identifiers kept separate', () => {
  for (const text of ['Ubed Space', '%UBED SPACE%', 'ubed   space']) {
    const { where, replacements } = buildWhere({ search: searchField.validate(text).value });
    assert.equal(replacements.phrase.toLowerCase(), '%ubed space%');
    assert.equal((where.match(/LIKE :phrase COLLATE utf8mb4_unicode_ci/g) || []).length, 8);
    assert.doesNotMatch(where, /Ubed|:like1/i);
  }
  assert.equal(buildWhere({ search: '50%_off' }).replacements.phrase, '%50\\%\\_off%');
});
 
test('filtered pagination counts only when needed and recovers a page past the end', async () => {
  const { finishSearchPage } = require('../src/helpers/search.helper');
  let calls = 0;
  const count = async () => { calls++; return 52; };
  assert.deepEqual(await finishSearchPage([1, 2], 2, 50, count), { rows: [1, 2], total: 52 });
  assert.equal(calls, 0);
  assert.deepEqual(await finishSearchPage([1, 2, 3], 2, 0, count), { rows: [1, 2], total: 52 });
  assert.deepEqual(await finishSearchPage([], 2, 90, count), { rows: [], total: 52 });
  assert.equal(calls, 2);
});
