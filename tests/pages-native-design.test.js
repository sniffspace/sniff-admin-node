const {test}=require('node:test');const assert=require('node:assert/strict');
const content=require('../src/modules/pages/pages.content');
const screen={screen:'about',sections:[{id:'value_section',enabled:true,type:'value_cards_section',data:{cards:[{title:'Vision'}]}}]};
const layout={version:1,order:['value_section','new_section'],blocks:[{id:'new_section',type:'section',v:1,blocks:[{id:'copy',type:'heading',v:1,props:{text:'A local guide'}}]}],names:{value_section:'Our values'},styles:{},hidden:[]};
test('native sections and new blocks share a validated draft and a stable original fingerprint',()=>{
 const path='page/builder_layout';const checked=content.check(screen,[{path,value:JSON.stringify(layout)}],{pictureExists:()=>false});
 assert.deepEqual(checked.errors,{});assert.equal(checked.edits[0].format,'layout');assert.deepEqual(JSON.parse(checked.edits[0].value).order,layout.order);
 assert.equal(content.staleOf(screen,checked.edits).size,0);
 for(const bad of [{...layout,order:['new_section','new_section']},{...layout,blocks:[{id:'bad',type:'unknown',v:1}]}]) assert.ok(content.check(screen,[{path,value:JSON.stringify(bad)}],{pictureExists:()=>false}).errors[path]);
});
