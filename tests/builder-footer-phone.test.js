const test = require('node:test');
const assert = require('node:assert/strict');
const { checkBlocks } = require('../src/modules/builder/builder.blocks');

test('the shared footer can independently turn its phone menus on and off', () => {
  for (const phone_menus of [true, false]) {
    const doc = { sections: [], phone_menus };
    assert.deepEqual(checkBlocks(doc, { sitePart: 'site_footer' }).content, doc);
    assert.equal(checkBlocks(doc, { sitePart: 'site_header' }).ok, false);
  }
  assert.equal(checkBlocks({ sections: [], phone_menus: 'yes' }, { sitePart: 'site_footer' }).ok, false);
});
