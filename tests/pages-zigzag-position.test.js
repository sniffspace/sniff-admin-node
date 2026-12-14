const test = require('node:test');
const assert = require('node:assert/strict');
const lists = require('../src/modules/pages/pages.lists');
const {checkBlocks} = require('../src/modules/builder/builder.blocks');
const {catalogue} = require('../src/modules/builder/builder.templates');

test('each native story card can keep its side or alternate after a reorder', () => {
  const value = [{title:'First',image:'first.webp',reversed:true},{title:'Second',image:'second.webp',reversed:false}];
  const field = lists.describeList({key:'rows',value,path:'sections/story/data/rows',labelParts:[],sectionId:'story',sectionType:'zigzag_section'});
  const side=field.keys.find(k=>k.key==='image_position');
  assert.deepEqual(side?.options,['auto','left','right']);
  assert.deepEqual(field.value.map(r=>r.image_position),['left','right']);
  const rows=[{...field.value[1],image_position:'auto'},{...field.value[0],image_position:'right'}];
  const result=lists.checkList(field,rows,value,{pictureExists:()=>false});
  assert.deepEqual(result.errors,{});
  assert.deepEqual(lists.listFromEdit(field,{format:'list',...result}).map(r=>r.image_position),['auto','right']);
  assert.ok(Object.keys(lists.checkList(field,[{...rows[0],image_position:'invalid'}],value,{pictureExists:()=>false}).errors).length);
});
test('the Zigzag story template has independent cards and survives publication with mixed sides',()=>{
 const sections=structuredClone(catalogue.find(t=>t.key==='image_text').variants.find(v=>v.key==='alternating').sections);
 const cards=sections[0].blocks;
 assert.deepEqual(cards.map(row=>row.props.image_position),['auto','auto']);
 cards[1].props.image_position='left';
 const checked=checkBlocks({sections},{mode:'publish'});
 assert.equal(checked.ok,true,JSON.stringify(checked.errors));
 assert.equal(checked.content.sections[0].blocks[1].props.image_position,'left');
});
