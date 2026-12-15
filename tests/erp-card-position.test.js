const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkDesign } = require('../src/modules/pages/pages.design');
const { check } = require('../src/modules/pages/pages.content');
const section = 'benefits_cards_section';
const path = 'sections/'+section+'/data/cards';
const screen = {screen:'benefits',sections:[{id:section,type:'icon_cards',enabled:true,data:{cards:[{title:'Welcome',icon:'bone-icon'}]}}]};
const wrap = {id:'rowSlot',type:'section',v:1,blocks:[{id:'cardList',type:'list',v:1,props:{items:[{text:'First item'}]}}]};
const layout = {version:1,order:[section],names:{[section]:'My benefits'},styles:{},blocks:[wrap],hidden:[],rowSlots:{rowSlot:path+'/0'}};

test('publishing keeps the list inside its card and rejects stale or malformed placements',()=>{
  const result = checkDesign(JSON.stringify(layout),screen,'publish');
  assert.equal(result.error,undefined);
  const checked = JSON.parse(result.value);
  assert.deepEqual(checked.rowSlots,layout.rowSlots);
  assert.equal(checked.names[section],'My benefits');
  for (const rowSlots of [{absent:path+'/0'},{cardList:path+'/0'},{rowSlot:path+'/1'},{rowSlot:path+'/-2'},
    {rowSlot:'sections/__proto__/data/cards/0'},{rowSlot:path+'/0/title'},{rowSlot:path+'/00'},[]]) {
    assert.ok(checkDesign(JSON.stringify({...layout,rowSlots}),screen).error,JSON.stringify(rowSlots));
  }
  for(const value of [{order:[section,'rowSlot']},{names:{[section]:'<bad>'}},{names:{[section]:'a'.repeat(101)}}]){
    assert.ok(checkDesign(JSON.stringify({...layout,...value}),screen).error);
  }
  assert.ok(!checkDesign(JSON.stringify({...layout,names:{[section]:'a'.repeat(100)}}),screen).error);
});

test('validation follows the edited list length even when the layout arrives before the cards',()=>{
  const card={origin:0,title:'Welcome',icon:'bone-icon'};
  const design={path:'page/builder_layout',value:JSON.stringify({...layout,rowSlots:{rowSlot:path+'/1'}})};
  const checked=check(screen,[design,{path,value:[card,card]}],{pictureExists:()=>false});
  assert.deepEqual(checked.errors,{});
  assert.equal(JSON.parse(checked.edits.find(edit=>edit.path===design.path).value).rowSlots.rowSlot,path+'/1');
  assert.ok(check(screen,[design,{path,value:[]}],{pictureExists:()=>false}).errors[design.path]);
});
