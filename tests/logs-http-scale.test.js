const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
require("express-async-errors");
const request = require("supertest");
const router = require("../src/modules/logs/logs.routes");
const auth = require("../src/modules/auth/auth.session");
const { database, records, walkOnly, countUnavailable, RANGE, LIST } = require("./logs-scale.fixture.cjs");
const logs = require("../src/modules/logs/logs.helper");
const { BLOCK } = require("../src/modules/logs/logs.cursor");
const { DETAIL_CHARS } = require("../src/modules/logs/logs.queries");
const app = express().use("/api/logs",router);

test("all four HTTP routes require sign-in and permission before any log read",async t=>{
  const calls=database(t,records(2));
  t.mock.method(auth,"resolveSession",async()=>({ok:true,authId:1,admin:{id:1,permissions:[]}}));
  for(const path of ["","/types","/export","/1"]){
    await request(app).get("/api/logs"+path).expect(401);
    await request(app).get("/api/logs"+path).set("Authorization","Bearer demo").expect(403);
  }
  assert.equal(calls.length,0);
});
test("validation, empty pages, locked detail and exact range travel through the mounted routes",async t=>{
  const rows=records(37);const calls=database(t,rows);
  t.mock.method(auth,"resolveSession",async()=>({ok:true,authId:1,admin:{id:1,permissions:["logs.view"]}}));
  const get=(path,q)=>request(app).get("/api/logs"+path).query(q).set("Authorization","Bearer demo");
  for(const q of [{from:"2026-02-31"},{from:"2026-02-01",to:"2026-01-01"},{per_page:999},{sort:"description"},{search:"x".repeat(121)},{after:"invalid"}]){
    await get("",q).expect(400);
  }
  await get("/1",{part:0}).expect(400);assert.equal(calls.length,0);
  const page=(await get("",{...RANGE,page:2,per_page:10}).expect(200)).body.data;
  assert.equal(page.pagination.summary,"Showing 11–20 of 37");
  assert.equal((await get("",{...RANGE,search:"absent"}).expect(200)).body.data.pagination.summary,"0 records");
  assert.equal((await get("/1",{}).expect(200)).body.data.identity_revealed,false);
  await get("/999",{}).expect(404);
  await get("/types",RANGE).expect(200);
  const file=await get("/export",{...RANGE,log_id:3}).expect(200);
  assert.deepEqual([...file.text.matchAll(/^"#(\d+)"/gm)].map(match => Number(match[1])), [3]);
});
test("deep previous pages are reloadable and reproduce the original rows over block boundaries in both orders",async t=>{
  const rows=records(BLOCK*3+19);database(t,rows);
  walkOnly(t); // the walk's own Previous and Next: the selection is too wide to count outright
  for(const order of ["asc","desc"]){
    const pages=[];let after;
    for(let page=1;page<=150;page++){
      const {data}=await logs.page({...RANGE,user_type:"host",after},{...LIST,page,order});
      pages.push(data);after=data.cursor;if(!after)break;
    }
    assert.ok(pages.length>15);let current=pages.at(-1);
    for(let i=pages.length-2;i>=0;i--){
      assert.equal(current.pagination.previous_page,i+1);
      const {data}=await logs.page({...RANGE,user_type:"host",after:current.previous_cursor},{...LIST,page:i+1,order});
      assert.deepEqual(data.rows.map(r=>r.id),pages[i].rows.map(r=>r.id));current=data;
    }
  }
});
test("large stored text is returned exactly across Unicode section boundaries with private fields protected",async t=>{
  const body="a".repeat(DETAIL_CHARS-1)+"🐾"+"b";
  database(t,[{...records(1)[0],user_id:0,description:body,save_new_data:body+"private"}]);
  const first=(await logs.one(1,false,1)).data, second=(await logs.one(1,false,2)).data;
  assert.equal(first.text_page.next,2);assert.equal(second.text_page.previous,1);
  assert.equal(second.text_page.next,null);assert.equal(first.summary+second.summary,body);
  assert.equal(second.after,"");assert.equal((await logs.one(1,true,2)).data.after,"bprivate");
  assert.equal((await logs.one(1,false,3)).code,400);
});

test("a five-million-entry logical day cannot increase the per-request query or candidate budget",async t=>{
  const { sequelize }=require("../src/bootstrap/database");
  const scan=require("../src/modules/logs/logs.scan");
  const population=5_000_000,calls=[];
  /* what ONE request costs: the log's kept count is built apart from any request, and is still being built here */
  countUnavailable(t);
  t.mock.method(sequelize,"query",async(sql,{replacements:v})=>{
    calls.push({sql,v});
    assert.match(sql,/FORCE INDEX/);assert.doesNotMatch(sql,/\bOFFSET\b/);
    if(sql.includes("ORDER BY id DESC LIMIT 1"))return [[{id:population}],[]];
    /* the day's own index range is measured up to a fixed number of entries and found too wide */
    if(sql.includes(") AS part")){assert.ok(v.limit<=100001);return [[{n:v.limit}],[]];}
    if(v.ids){assert.ok(v.ids.length<=scan.SPAN_ENTRIES);return [[],[]];}
    assert.ok(v.limit<=BLOCK+1);
    const first=Number(v.cursorId||population+1)-1;
    return [Array.from({length:v.limit},(_,i)=>({id:first-i,at:"2026-12-01 12:00:00"})),[]];
  });
  const filters={from:"2026-12-01",search:"a rare match"};
  const first=(await logs.page(filters,LIST)).data;
  assert.equal(first.searched.entries_seen,BLOCK);assert.equal(first.total,null);assert.ok(first.cursor);
  assert.ok(calls.length<=6);
  const count=calls.length;
  const next=(await logs.page({...filters,after:first.cursor},{...LIST,page:2})).data;
  assert.ok(calls.length-count<=4);assert.equal(next.searched.entries_seen,BLOCK);
});
test("two active reads leave a third request with a retryable response before SQL",async t=>{
  const controller=require("../src/modules/logs/logs.controller");
  let release,entered=0;const gate=new Promise(resolve=>{release=resolve;});
  t.mock.method(logs,"types",async()=>{entered++;await gate;return {status:"1",message:"Types",type:"types",data:{rows:[]}};});
  const res=()=>({headers:{},setHeader(k,v){this.headers[k]=v;},status(n){this.code=n;return this;},json(){}});
  const a=controller.types({validQuery:{}},res()),b=controller.types({validQuery:{}},res());
  const busy=res();await controller.types({validQuery:{}},busy);assert.equal(busy.code,429);assert.equal(entered,2);
  release();await Promise.all([a,b]);
  const idle=res();await controller.types({validQuery:{}},idle);assert.equal(idle.code,200);
});

test("a saturated shared pool returns a retryable response before queuing a log query", async t => {
  const {sequelize} = require("../src/bootstrap/database");
  const pool = sequelize.connectionManager.pool;
  t.mock.getter(pool, "size", () => pool.maxSize);
  t.mock.getter(pool, "available", () => 0);
  const calls = database(t, records(1));
  t.mock.method(auth,"resolveSession",async()=>({ok:true,authId:1,admin:{id:1,permissions:["logs.view"]}}));
  const result = await request(app).get("/api/logs").query(RANGE).set("Authorization","Bearer demo");
  assert.equal(result.status,429);
  assert.equal(result.headers["retry-after"],"2");
  assert.equal(calls.length,0);
});
