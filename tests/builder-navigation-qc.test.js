const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkBlocks } = require('../src/modules/builder/builder.blocks');
const { menusOf } = require('../src/modules/builder/builder.navigation');
const layout = { header: { menu_items: [{ label: 'Find a space', route:'/find-a-space' }] }, mobile_menu: { sections: [] } };
test('header menu drafts survive validation only for the reserved header and its destinations', () => {
  const navigation = menusOf(layout, 'site_header');
  const content = { sections: [], navigation };
  assert.deepEqual(checkBlocks(content, { sitePart: 'site_header', mode:'publish' }).content, content);
  assert.equal(checkBlocks(content, {}).ok, false);
  navigation[0].links[0].target = 'data:text/plain,example';
  assert.equal(checkBlocks(content, { sitePart:'site_header' }).ok, false);
});
