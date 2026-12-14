const test=require('node:test');
const assert=require('node:assert/strict');
const {checkDesign}=require('../src/modules/pages/pages.design');
const screen={screen:'home',sections:[]};
const base={version:1,blocks:[],hidden:[],order:[],styles:{},names:{}};
test('home display edits retain titles and visibility, and cannot supply live counts',()=>{
  const cards={'activity_section.fetch':{title:'Play fetch',enabled:false}};
  assert.deepEqual(JSON.parse(checkDesign(JSON.stringify({...base,cards}),screen).value).cards,cards);
  assert.ok(checkDesign(JSON.stringify({...base,cards:{'stats_section.registered_dogs':{count:2000}}}),screen).error);
});
