const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkDesign } = require('../src/modules/pages/pages.design');
const { check } = require('../src/modules/pages/pages.content');

const hero = 'hero_section';
const screen = {screen:'about',sections:[{id:hero,type:hero,enabled:true,data:{title:'Welcome',description:'Hello'}}]};
const wrap = {id:'inside',type:'section',v:1,blocks:[{id:'first',type:'heading',v:1,props:{text:'More'}}]};
const layout = {version:1,order:[hero],names:{},styles:{},blocks:[wrap],hidden:['inside']};

test('draft and publish preserve the content anchor without creating a lower page section',()=>{
  for (const path of ['sections/hero_section/enabled','sections/hero_section/data/title','sections/hero_section/data/description']) {
    const value=JSON.stringify({...layout,rowSlots:{inside:path}});
    const saved=check(screen,[{path:'page/builder_layout',value}],{pictureExists:()=>false});
    assert.deepEqual(saved.errors,{});
    const checked=checkDesign(value,screen,'publish');
    assert.equal(checked.error,undefined);
    const published=JSON.parse(checked.value);
    assert.deepEqual(published.order,[hero]);
    assert.equal(published.rowSlots.inside,path);
    assert.equal(published.blocks[0].blocks[0].id,'first');
  }
});

test('unknown, repeated and incorrectly nested section content anchors are rejected',()=>{
  const at='sections/hero_section/data/title';
  for (const key of ['sections/hero_section/data/other','sections/unknown/enabled','page/title',at+'/0','sections/hero_section/data/__proto__']) {
    assert.ok(checkDesign(JSON.stringify({...layout,rowSlots:{inside:key}}),screen).error,key);
  }
  assert.ok(checkDesign(JSON.stringify({...layout,rowSlots:{first:at}}),screen).error);
  assert.ok(checkDesign(JSON.stringify({...layout,order:[hero,'inside'],rowSlots:{inside:at}}),screen).error);
});
