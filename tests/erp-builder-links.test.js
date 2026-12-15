const {test} = require('node:test');
const assert = require('node:assert/strict');
const {checkBlocks} = require('../src/modules/builder/builder.blocks');

test('picture links support blank or pasted addresses and reject unsafe schemes and mixed content',()=>{
  const check = href => checkBlocks({sections:[{id:'main',type:'section',v:1,blocks:[
    {id:'photo',type:'picture',v:1,props:{src:'about-myth.webp',alt:'A park',href}}
  ]}]},{mode:'publish'});
  for (const href of ['  ',' /walks/guide ',' https://example.test/park ','#dog','mailto:info@example.test','tel:123456']){
    const result=check(href);
    assert.equal(result.ok,true,JSON.stringify(result.errors));
    assert.equal(result.content.sections[0].blocks[0].props.href??'',href.trim());
  }
  for (const href of ['javascript:alert(1)',' //example.com','/\\evil','http://example.test','https://user:pass@example.test','https://example.test/a b']) {
    assert.equal(check(href).ok,false);
  }
});
