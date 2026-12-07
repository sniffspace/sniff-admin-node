process.env.LOG_EXPORT_MAX_ROWS = "3";
process.env.ADMIN_EXPORT_CHUNK = "2";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { records, database, csv, RANGE, LIST } = require("./logs-scale.fixture.cjs");
const logs = require("../src/modules/logs/logs.helper");
const exporter = require("../src/modules/logs/logs.export");
const controller = require("../src/modules/logs/logs.controller");
const { sequelize } = require("../src/bootstrap/database");

test("empty, cap minus one, exact cap and cap plus one produce accurate CSV and continuation",async t=>{
  const rows=[];database(t,rows);
  for(const n of [0,2,3,4]){
    rows.splice(0,rows.length,...records(n));
    const file=await csv({...RANGE,sort:"id",order:"asc"});
    assert.ok(file.text.startsWith('\uFEFF"Entry","When (Sydney)"'));
    assert.deepEqual(file.ids,rows.slice(0,3).map(r=>r.id));assert.equal(Boolean(file.next),n>3);
    if(file.next)assert.deepEqual((await csv({...RANGE,sort:"id",order:"asc",after:file.next})).ids,[4]);
  }
});
test("filtered person exports preserve the selected ordering and snapshot across parts",async t=>{
  const rows=records(37);database(t,rows);
  for(const order of ["asc","desc"]){
    const filters={...RANGE,user_id:7,log_type:"Payment failed",sort:"id",order};
    const first=(await logs.page(filters,{...LIST,sort:"id",order})).data;
    const expected=first.rows.map(r=>r.id);
    let part=await csv({...filters,snapshot:first.snapshot}),ids=[...part.ids];
    rows.push({...rows[2],id:500+rows.length});
    while(part.next){part=await csv({...filters,after:part.next});ids.push(...part.ids);}
    assert.deepEqual(ids,expected);
  }
});
test("formula-like values and delimiters survive as text",()=>{
  assert.equal(exporter.csvLine(['  =1','a,"b"','\n@x']),'"\'  =1","a,""b""","\'\n@x"\r\n');
});
test("backpressure pauses reads, disconnect releases the slot, and concurrent exports are rejected before SQL",async t=>{
  const calls=database(t,records(16));const sink=new EventEmitter();const sent={};
  sink.setHeader=()=>{};sink.status=()=>sink;sink.removeHeader=()=>{};sink.end=()=>{};
  let blocked;const waiting=new Promise(resolve=>{blocked=resolve;});
  sink.write=()=>{blocked();return false;};
  const pending=controller.exportCsv({validQuery:RANGE},sink);
  await waiting;const count=calls.length;
  const busy={setHeader:(k,v)=>{sent[k]=v;},status(code){sent.code=code;return this;},json(){}};
  await controller.exportCsv({validQuery:RANGE},busy);
  assert.equal(sent.code,429);assert.equal(sent["Retry-After"],"2");assert.equal(calls.length,count);
  sink.destroyed=true;sink.emit("close");await pending;
  assert.equal(calls.length,count);assert.deepEqual((await csv({...RANGE,log_id:1})).ids,[1]);
});
test("an export that fails before writing produces an HTTP error and never returns a successful partial file",async t=>{
  t.mock.method(sequelize,"query",async()=>{throw Object.assign(new Error("timeout"),{original:{errno:3024}});});
  const sent={};const res={setHeader(){},removeHeader(){},status(n){sent.status=n;return this;},json(v){sent.body=v;}};
  await controller.exportCsv({validQuery:RANGE},res);assert.equal(sent.status,503);assert.equal(sent.body.success,"0");
});
test("a disconnect before reading does no work and an interrupted file never gets a clean end",async t=>{
  const calls=database(t,records(7));
  await exporter.writeExport({},logs.prepareExport(RANGE).data,()=>{},()=>true);assert.equal(calls.length,0);
  const res=new EventEmitter();let ended=false,destroyed=false;res.status=()=>res;res.setHeader=()=>{};
  res.write=()=>{res.headersSent=true;throw Error("broken connection");};
  res.end=()=>{ended=true;};res.destroy=()=>{destroyed=true;};
  await controller.exportCsv({validQuery:RANGE},res);assert.equal(ended,false);assert.equal(destroyed,true);
});
