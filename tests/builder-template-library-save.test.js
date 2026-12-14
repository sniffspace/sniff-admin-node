const {test}=require('node:test');
const assert=require('node:assert/strict');
require('./_setup');
const {sequelize}=require('../src/bootstrap/database');
const locks=require('../src/helpers/lock.helper');
const logs=require('../src/helpers/log.helper');
const original=locks.withNamedLock;
locks.withNamedLock=(_key,_busy,work)=>work();
const library=require('../src/modules/builder/builder.library');
locks.withNamedLock=original;

test('saving a template binds every named SQL parameter and keeps the template out of public routing',async t=>{
 let row;
 t.mock.method(logs,'writeActivity',async()=>{});
 t.mock.method(sequelize,'query',async(sql,{replacements:r})=>{
   if(sql===library.SQL.INSERT){for(const [,key] of sql.matchAll(/:([a-z_]+)/g))assert.ok(Object.hasOwn(r,key),'Missing SQL parameter '+key);assert.equal(r.serve,0);row={id:1,kind:r.kind,entry_key:r.key,name:r.name,state:'unpublished',version_no:0};return [1,1];}
   if(sql===library.SQL.BY_ENTRY && row)return [[row],[]];return [[],[]];
 });
 const result=await library.add('template',{name:'Garden introduction',description:''},{id:1,user:{id:1}});
 assert.equal(result.status,'1',result.message);
});
