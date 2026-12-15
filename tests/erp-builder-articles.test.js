const { test } = require('node:test');
const assert = require('node:assert/strict');
const { editorBlocks, checkBlocks } = require('../src/modules/builder/builder.blocks');

test('article controls match the feed maximum while previously saved limits still open', () => {
  const field = editorBlocks.news_list.fields.limit;
  assert.equal(field.min, 1);
  assert.equal(field.max, 20);
  for (const limit of [1, 19, 20, 21, 24]) {
    const result = checkBlocks({sections:[{id:'main',type:'section',v:1,blocks:[
      {id:'posts',type:'news_list',v:1,props:{limit}}
    ]}]}, {mode:'publish'});
    assert.equal(result.ok, true);
  }
});
