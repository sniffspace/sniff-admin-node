const { test } = require("node:test");
const assert = require("node:assert/strict");
const logs = require("../src/modules/logs/logs.helper");
const scan = require("../src/modules/logs/logs.scan");
const { sequelize } = require("../src/bootstrap/database");
const { records, database, walkOnly, countUnavailable, LIST, RANGE } = require("./logs-scale.fixture.cjs");

test("no dates lists the whole log, newest first, with its exact total - not today only", async t => {
  /* Owner, 7 Dec 2026: the screen opened on today only, so a quiet day looked like an empty log. */
  const rows = records(40);
  rows[0].created_date = "2019-03-05 09:00:00"; rows[1].created_date = logs.todayKey() + " 09:00:00";
  database(t, rows);
  const { data } = await logs.page({}, LIST);
  assert.equal(data.window, null);
  assert.equal(data.scope, "every entry in the log");
  assert.equal(data.total, 40);
  assert.equal(data.counted, true);
  assert.equal(data.pagination.page_label, "Page 1 of 4");
  const newestFirst = rows.toSorted((a, b) => b.created_date.localeCompare(a.created_date) || b.id - a.id).map(r => r.id);
  assert.deepEqual(data.rows.map(r => r.id), newestFirst.slice(0, 10));
  const last = (await logs.page({}, { ...LIST, page: 4 })).data;
  assert.deepEqual(last.rows.map(r => r.id), newestFirst.slice(30));
  assert.equal(last.rows.at(-1).id, 1, "the oldest entry, years back, is the last row of the last page");
});
test("31-day and multi-year windows both return exact totals when their physical scope is small", async t => {
  database(t, records(20));
  for (const range of [{ from:"2026-11-01", to:"2026-12-01" }, RANGE]) {
    const { data } = await logs.page({ ...range, log_type:"Payment failed" }, LIST);
    assert.equal(data.total, 7);
    assert.equal(data.counted, true);
    assert.ok(data.rows.every(r => r.kind === "Payment failed"));
  }
});
test("person, date, type, reference, role and literal text are intersected for rows and count", async t => {
  const rows = records(100), calls = database(t, rows);
  const filters = { ...RANGE, user_id:7, job_id:4, user_type:"host", log_type:"Payment failed", search:"50%_!" };
  const expected = rows.filter(r => r.user_id===7 && r.job_id===4 && r.user_type==="host" && r.log_type==="Payment failed" && r.description.includes("50%_!"));
  const { data } = await logs.page(filters, LIST);
  assert.deepEqual(data.rows.map(r => r.id), expected.map(r => r.id));
  assert.equal(data.total, expected.length);
  assert.ok(calls.some(c => /idx_log_user/.test(c.sql)));
  assert.ok(calls.filter(c => /LIKE/.test(c.sql)).every(c => /id IN \(:ids\)/.test(c.sql)));
});
test("one id still obeys every other explicit filter and never receives an implicit date", async t => {
  database(t, records(3));
  assert.equal((await logs.page({log_id:1},LIST)).data.total, 1);
  assert.equal((await logs.page({log_id:1,user_id:7},LIST)).data.total, 0);
  assert.equal((await logs.page({log_id:1,from:"2020-01-01"},LIST)).data.total, 0);
});
test("an entry at midnight belongs only to its own Sydney day", async t => {
  const rows=records(3); rows[1].created_date="2026-12-02 00:00:00"; rows[2].created_date="2026-11-30 23:59:59";
  database(t,rows);
  assert.deepEqual((await logs.page({from:"2026-12-01"},LIST)).data.rows.map(r=>r.id),[1]);
});
test("a small filtered selection keeps its totals and snapshot exact across page sizes, ties, and new arrivals", async t => {
  const rows=records(60); database(t,rows);
  const filters={...RANGE,log_type:"Payment failed"};
  const first=(await logs.page(filters,LIST)).data;
  assert.equal(first.total,20);
  rows.push({...rows[0],id:999,created_date:"2026-12-01 12:00:59"});
  const second=(await logs.page({...filters,after:first.snapshot},{...LIST,page:2})).data;
  assert.equal(second.total,20); assert.equal(second.pagination.from,11);
  assert.equal(new Set([...first.rows,...second.rows].map(r=>r.id)).size,20);
  assert.equal((await logs.page({...filters,after:first.snapshot},{...LIST,perPage:25})).code,400);
});
test("a selection with no filter is counted live: a new entry changes the total and the pages on the next call", async t => {
  const rows=records(30); database(t,rows);
  const first=(await logs.page(RANGE,LIST)).data;
  assert.equal(first.total,30); assert.equal(first.snapshot,undefined); assert.equal(first.cursor,null);
  rows.push({...rows[0],id:999,created_date:"2026-12-01 12:00:59"});
  const again=(await logs.page(RANGE,LIST)).data;
  assert.equal(again.total,31); assert.equal(again.rows[0].id,999);
  const second=(await logs.page(RANGE,{...LIST,page:2})).data;
  assert.equal(second.total,31); assert.equal(second.pagination.from,11);
  const order=rows.toSorted((a,b)=>b.created_date.localeCompare(a.created_date)||b.id-a.id).map(r=>r.id);
  assert.deepEqual(second.rows.map(r=>r.id),order.slice(10,20));
});
test("an arbitrarily deep page cannot restart a search too wide to count, or offset into the table",async t=>{
  const calls=database(t,records(scan.SPAN_ENTRIES+1));
  walkOnly(t); countUnavailable(t); // one request's own cost, apart from the log's kept count
  assert.equal((await logs.page({...RANGE,search:"rare"},{...LIST,page:20000})).code,400);
  assert.ok(calls.length<=2);
});
test("a deep page of a selection small enough to count answers from the count alone, reading no rows",async t=>{
  const calls=database(t,records(scan.SPAN_ENTRIES+1));
  countUnavailable(t); // one request's own cost, apart from the log's kept count
  const result=await logs.page({...RANGE,search:"recorded"},{...LIST,page:20000});
  assert.equal(result.status,"1"); assert.deepEqual(result.data.rows,[]);
  assert.equal(result.data.total,calls.length&&records(scan.SPAN_ENTRIES+1).filter(r=>r.description.includes("recorded")).length);
  assert.match(result.data.pagination.summary,/^No rows on this page/);
  assert.equal(calls.some(c=>/ORDER BY/.test(c.sql)&&/LIKE/.test(c.sql)),false,"no page of rows is read past the end");
  assert.ok(calls.length<=4);
});
test("both supported engine deadlines return a retryable response, while unexpected errors propagate",async t=>{
  const mock=t.mock.method(sequelize,"query",async()=>{throw Object.assign(new Error("stopped"),{original:{errno:3024}});});
  assert.equal((await logs.page(RANGE,LIST)).code,503);
  mock.mock.mockImplementation(async()=>{throw Object.assign(new Error("stopped"),{original:{errno:1969}});});
  assert.equal((await logs.page(RANGE,LIST)).code,503);
  mock.mock.mockImplementation(async()=>{throw new Error("unrelated database failure");});
  await assert.rejects(logs.page(RANGE,LIST),/unrelated database failure/);
});
test("type suggestions are bounded for dense days and people, and exact for a small selection",async t=>{
  const data=records(scan.SPAN_ENTRIES*2);const calls=database(t,data);
  for (const filters of [RANGE,{user_id:7}]) {
    const types=(await logs.types(filters)).data;
    assert.equal(types.counts_from_sample,true);assert.equal(types.sample_size,scan.SPAN_ENTRIES);
  }
  data.splice(9);
  const types=(await logs.types(RANGE)).data;
  assert.equal(types.counts_from_sample,false);
  assert.equal(types.rows.reduce((sum,r)=>sum+r.count,0),9);
  assert.ok(calls.filter(c=>/GROUP BY/.test(c.sql)).every(c=>c.replacements.ids.length<=scan.SPAN_ENTRIES));
});
test("stored payloads and sign-in identity are withheld while locked", async t=>{
  database(t,[{...records(1)[0],user_id:0,user:"sensitive-login",save_old_data:"sensitive-old",device_request:"sensitive-device"}]);
  const locked=(await logs.one(1,false)).data, open=(await logs.one(1,true)).data;
  assert.equal(JSON.stringify(locked).includes("sensitive-"),false);
  assert.equal(open.who.sign_in,"sensitive-login");assert.equal(open.before,"sensitive-old");
  assert.equal((await logs.one(999)).code,404);
});

test("a search finds every word typed, in what happened, the type, the person or the space, and a number finds its entry, record or person", async t => {
  const rows = records(40);
  rows[4].description = "Booking cancelled by the host"; rows[4].space_name = "Ubed Space";
  rows[9].description = "Booking cancelled by the guest"; rows[9].space_name = "Other Park";
  rows[11].job_id = 31; rows[30].user_id = 31;
  database(t, rows);
  const ids = async (search) => (await logs.page({ search }, { ...LIST, perPage: 100, sort: "id", order: "asc" })).data;
  /* both words, in any order, across two different columns */
  assert.deepEqual((await ids("ubed cancelled")).rows.map(r => r.id), [5]);
  assert.deepEqual((await ids("cancelled   UBED")).rows.map(r => r.id), [5]);
  assert.deepEqual((await ids("cancelled")).rows.map(r => r.id), [5, 10]);
  assert.equal((await ids("cancelled nobody")).total, 0);
  /* a number is the entry with that number, the record with that number and the person with that number */
  assert.deepEqual((await ids("31")).rows.map(r => r.id), [12, 31]);
  assert.deepEqual((await ids("#31")).rows.map(r => r.id), [12, 31]);
  /* the wildcard characters a person may type are looked for as themselves */
  assert.deepEqual((await ids("50%_!")).rows.map(r => r.id), rows.filter(r => r.description.includes("50%_!")).map(r => r.id));
  const counted = await ids("cancelled");
  assert.deepEqual([counted.total, counted.counted, counted.pagination.page_label], [2, true, "Page 1 of 1"]);
  assert.deepEqual(require("../src/modules/logs/logs.queries").searchTerms("a b c d e f g"), ["a", "b", "c", "d", "e f g"]);
});
