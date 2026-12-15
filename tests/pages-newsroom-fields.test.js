const assert = require('node:assert/strict');
const { test } = require('node:test');
const { inventory, check } = require('../src/modules/pages/pages.content');

test('News Room exposes its link wording while Media headlines, publication dates and links stay read-only', () => {
  const path = 'sections/media_cards_section/data/';
  const items = [{ title: 'Story', published: '8 May 2026', url: '/articles/one', image: 'news.webp' }];
  const screen = { screen: 'media', sections: [{
    id: 'media_cards_section', type: 'media_cards_section', enabled: true, data: {link_label: 'Read article', items},
  }] };
  const options = {pictureExists: () => false};
  const {fields} = inventory(screen).sections[0];
  assert.deepEqual(fields.map(field => field.path), [path + 'link_label']);
  for (const count of [fields[0].max - 1, fields[0].max]) {
    const wording = 'a'.repeat(count);
    const saved = check(screen, [{path: path + 'link_label', value: wording}], options);
    assert.equal(saved.edits[0].value, wording);
  }
  for (const [field, value] of [['link_label', 'a'.repeat(fields[0].max + 1)], ['items', []], ['items/0/title', 'Changed']]) {
    const refused = check(screen, [{path: path + field, value}], options);
    assert.ok(Object.keys(refused.errors).length);
    assert.deepEqual(refused.edits, []);
  }
});
