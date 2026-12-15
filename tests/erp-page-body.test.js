const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkDesign } = require('../src/modules/pages/pages.design');

const addition = { id:'addition', type:'section', v:1, blocks:[{id:'box', type:'box', v:1, blocks:[]}] };
const design = {version:1, order:['addition','page_body'], blocks:[addition], names:{}, styles:{}, hidden:[]};

test('pages with one built-in body accept new content on either side without allowing unknown section IDs', () => {
  for (const screen of ['not_found','sitemap','subscription_success']) {
    for (const order of [design.order, [...design.order].reverse()]) {
      const checked = checkDesign(JSON.stringify({...design,order}), screen === 'not_found' ? {screen} : {_screen:screen});
      assert.equal(checked.error, undefined);
      assert.deepEqual(JSON.parse(checked.value).order, order);
    }
    assert.ok(checkDesign(JSON.stringify({...design,order:['addition','not_a_section']}), {screen}).error);
  }
  assert.ok(checkDesign(JSON.stringify(design), {screen:'benefits', sections:[{id:'cards'}]}).error);
});
