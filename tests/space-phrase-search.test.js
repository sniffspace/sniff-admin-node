const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildWhere } = require('../src/modules/spaces/spaces.queries');
const { searchField } = require('../src/helpers/pagination.helper');

// Owner, 18 Dec 2026: every word is searched on its own (each must be found) - no longer one phrase.
test('a mixed-case space search binds each word once across eight fields, with numeric identifiers kept separate', () => {
  for (const text of ['Ubed Space', '%UBED SPACE%', 'ubed   space']) {
    const { where, replacements } = buildWhere({ search: searchField.validate(text).value });
    assert.deepEqual([replacements.like0.toLowerCase(), replacements.like1.toLowerCase()], ['%ubed%', '%space%']);
    assert.equal((where.match(/LIKE :like0 COLLATE utf8mb4_unicode_ci/g) || []).length, 8);
    assert.equal((where.match(/LIKE :like1 COLLATE utf8mb4_unicode_ci/g) || []).length, 8);
    assert.doesNotMatch(where, /Ubed|:num/i, 'the typed text is bound, never in the SQL; words are not ids');
  }
  assert.equal(buildWhere({ search: '50%_off' }).replacements.like0, '%50\\%\\_off%');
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
