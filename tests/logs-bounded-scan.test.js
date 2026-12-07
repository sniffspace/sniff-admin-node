const { test } = require("node:test");
const assert = require("node:assert/strict");
const scan = require("../src/modules/logs/logs.scan");
const logs = require("../src/modules/logs/logs.helper");
const { records, database, walkOnly, LIST, RANGE } = require("./logs-scale.fixture.cjs");

for (const sort of ["id", "created_date"]) for (const order of ["asc", "desc"]) {
  test(`dense filtered pages follow ${sort} ${order}, ties and the exact final total`,async t=>{
    const rows=records(scan.SPAN_ENTRIES*2+17);const calls=database(t,rows);
    /* This is the WALK, which has to keep its order over ties and block boundaries: the selection
       is made too wide to count outright, as a wide search is on the real log. A selection small
       enough to count is numbered instead, and logs-scale-regression.test.js covers that. */
    walkOnly(t);
    const filters={...RANGE,search:"recorded"};
    const expected=rows.filter(r=>r.description.includes("recorded")).sort((a,b)=>
      (order==="asc"?1:-1)*((sort==="id"?0:a.created_date.localeCompare(b.created_date))||a.id-b.id)).map(r=>r.id);
    let after, data, firstCursor;const ids=[];
    for(let page=1;page<60;page++){
      const answer=await logs.page({...filters,after},{...LIST,perPage:25,page,sort,order});
      assert.equal(answer.status,"1");data=answer.data;ids.push(...data.rows.map(r=>r.id));
      assert.equal(data.pagination.next_page, data.cursor ? page+1:null);
      if(page===1)firstCursor=data.cursor;
      if(!data.cursor)break;
      if (data.total !== null) assert.equal(data.total,expected.length);after=data.cursor;
    }
    assert.deepEqual(ids,expected);assert.equal(data.total,expected.length);
    assert.equal((await logs.page({...filters,search:"changed",after:firstCursor},{...LIST,perPage:25,page:2,sort,order})).code,400);
    assert.ok(calls.every(c=>!c.replacements.ids||c.replacements.ids.length<=scan.SPAN_ENTRIES));
  });
}
test("sparse requests stop on the last examined key, including the partial final slice",async t=>{
  const n=scan.SPAN_ENTRIES*scan.SPANS_PER_REQUEST+5;database(t,records(n));
  /* A search this sparse over a window this wide is exactly what cannot be counted outright
     on the real log; what must then happen is this walk, reporting how far it has looked. */
  walkOnly(t);
  const filters={...RANGE,search:"no such activity"};
  const first=(await logs.page(filters,LIST)).data;
  assert.equal(first.rows.length,0);assert.equal(first.searched.entries_seen,n-5);
  assert.ok(first.has_more);assert.equal(first.counted,false);
  const end=(await logs.page({...filters,after:first.cursor},{...LIST,page:2})).data;
  assert.equal(end.searched.entries_seen,5);assert.equal(end.total,0);
  assert.equal(end.pagination.previous_page,1);
  const back=(await logs.page({...filters,after:end.previous_cursor},LIST)).data;
  assert.deepEqual(back.rows,first.rows);assert.equal(back.pagination.next_page,2);
});
for (const walking of [false, true]) {
test(`one prolific person's history includes NULL timestamps in both sort directions, ${walking ? "walked" : "numbered"}`,async t=>{
  const rows=records(scan.SPAN_ENTRIES*2+5);for(const r of rows){r.user_id=7;if(r.id%4===0)r.created_date=null;}database(t,rows);
  if(walking)walkOnly(t);
  for(const order of ["asc","desc"]){
    let after;const ids=[];
    for(let page=1;page<=Math.ceil(rows.length/25)+1;page++){
      const {data}=await logs.page({user_id:7,after},{...LIST,page,perPage:25,order});
      /* one person's own index range is small enough to count: every page is numbered and totalled */
      if(!walking){assert.equal(data.total,rows.length);assert.equal(data.cursor,null);}
      ids.push(...data.rows.map(r=>r.id));after=data.cursor;if(!data.pagination.next_page)break;
    }
    const expected=rows.toSorted((a,b)=>(order==="asc"?1:-1)*(String(a.created_date||"").localeCompare(String(b.created_date||""))||a.id-b.id)).map(r=>r.id);
    assert.deepEqual(ids,expected);
  }
});
}
test("malformed or replayed cursors are rejected before reading any records",async t=>{
  const calls=database(t,records(2));
  for(const after of ["bad","a."+"a".repeat(43)])assert.equal((await logs.page({...RANGE,after},LIST)).code,400);
  assert.equal(calls.length,0);
});
