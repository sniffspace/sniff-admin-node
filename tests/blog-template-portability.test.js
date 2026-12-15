const { test } = require('node:test');
const assert = require('node:assert/strict');
const { editorBlocks, checkBlocks } = require('../src/modules/builder/builder.blocks');
const check = props => checkBlocks({ sections: [{ id: 'section1', type: 'section', v: 1,
  blocks: [{ id: 'articles', type: 'news_list', v: 1, props }] }] }, { mode: 'publish' });

test('the editor can round trip live articles without importing arbitrary feeds or raw posts', () => {
  assert.ok(editorBlocks.news_list);
  for (const limit of [1, 8, 9, 10, 24]) {
    const props = { title: 'Tips for dogs', cta_label: 'All articles', show_cta: true, limit };
    assert.deepEqual(check(props).content?.sections[0].blocks[0].props, props);
  }
  for (const bad of [{ limit: -1 }, { limit: 0 }, { limit: 25 }, { show_cta: 'yes' }, { items: [] }, { feed: 'https://example.org' }, { cta_label: 'a'.repeat(81) }]) {
    assert.equal(check(bad).ok, false);
  }
});
