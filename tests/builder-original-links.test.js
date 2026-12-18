const test=require('node:test');
const assert=require('node:assert/strict');
const {sequelize}=require('../src/bootstrap/database');
const library=require('../src/modules/builder/builder.library');

test('where used protects live site parts and linked sections inside the original page edits format',async t=>{
  const ref={id:'intro',type:'saved_section',v:1,props:{key:'park_news'}};
  const original=JSON.stringify([{path:'page/builder_layout',format:'layout',value:JSON.stringify({blocks:[ref]})}]);
  const header=JSON.stringify({sections:[ref]});
  t.mock.method(sequelize,'query',async (sql,opts)=>{
    if(sql===library.SQL.BY_ENTRY)return [[{id:10,kind:'saved_section',entry_key:'park_news',name:'Latest'}]];
    assert.match(sql,/'shared_part'/);
    if(sql===library.SQL.USED_MAIN){
      return [[{id:1,kind:'page',entry_key:'about',content:original},{id:2,kind:'shared_part',entry_key:'site_footer',content:header}]];
    }
    assert.equal(sql,library.SQL.USED_VERSIONS);
    return [[{id:3,kind:'page',entry_key:'home',state:'draft',content:original,version_no:4}]];
  });
  const result=await library.whereUsed('saved_section','park_news');
  assert.equal(result.data.blocking,3);
});
