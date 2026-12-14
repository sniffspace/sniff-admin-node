const test = require('node:test');
const assert = require('node:assert/strict');
const { checkDesign } = require('../src/modules/pages/pages.design');
const screen = { sections: [{ id: 'intro' }, { id: 'features' }] };
const design = { version: 1, order: ['intro', 'features', 'custom'], names: {}, hidden: [], styles: {},
  blocks: [{ id: 'custom', type: 'section', v: 1, blocks: [
    { id: 'first', type: 'box', v: 1, blocks: [] }, { id: 'second', type: 'box', v: 1, blocks: [] }] }],
};
const check = slots => checkDesign(JSON.stringify({ ...design, slots }), screen, 'publish');
test('original sections retain one live source when placed inside another container', () => {
  assert.deepEqual(JSON.parse(check({ first: 'intro' }).value).slots, { first: 'intro' });
  for (const slots of [{ custom: 'intro' }, { first: 'other_page' }, { first: 'intro', second: 'intro' }, { missing: 'intro' }])
    assert.ok(check(slots).error);
});
