// The log's kept count (logs.tally.js) and the numbered pages read from it (logs.ranked.js).
// The spans are made tiny here so a log of a few thousand entries goes through everything a
// six-million-entry one does: a build in many slices, the settled part, the newest part that is
// read again, and pages that start deep inside the list.
process.env.LOG_TALLY_FOLD_SPAN = "64";
process.env.LOG_TALLY_SLICE = "50";
process.env.LOG_BOUNDED_ENTRIES = "1000";
const test = require("node:test");
const assert = require("node:assert/strict");
const logs = require("../src/modules/logs/logs.helper");
const tally = require("../src/modules/logs/logs.tally");
const { sequelize } = require("../src/bootstrap/database");
const { database, countUnavailable, LIST } = require("./logs-scale.fixture.cjs");

/** A log whose ids are NOT in date order, with busy seconds, quiet days and entries with no date. */
function history(count) {
  return Array.from({ length: count }, (_, i) => {
    const id = i + 1;
    const day = String(1 + ((id * 7) % 28)).padStart(2, "0");
    const month = id % 3 === 0 ? "10" : id % 3 === 1 ? "11" : "12";
    const busy = id % 5 === 0; // one second of one day takes a fifth of the log: far more than a slice
    const at = id % 97 === 0 ? null : busy ? "2026-11-15 09:30:00"
      : `2026-${month}-${day} ${String(id % 24).padStart(2, "0")}:${String(id % 60).padStart(2, "0")}:${String((id * 13) % 60).padStart(2, "0")}`;
    return { id, user_id: 7, user_name: "Test fixture", user_type: "Host", job_id: 0, log_type: "Login success", description: "recorded", created_date: at };
  });
}

/** Opens a log whose count has already been built, as it has on a server that has been up a moment. */
async function counted(t, rows, clock) {
  const calls = database(t, rows);
  if (clock) tally.reset({ now: clock });
  assert.ok(await tally.refresh(), "the count was built");
  return calls;
}

const ordered = (rows, sort, order) => rows.toSorted((a, b) => (order === "asc" ? 1 : -1) *
  (sort === "id" ? a.id - b.id : String(a.created_date || "").localeCompare(String(b.created_date || "")) || a.id - b.id)).map((r) => r.id);
const inWindow = (rows, win) => (win ? rows.filter((r) => r.created_date && r.created_date >= `${win.from} 00:00:00` && r.created_date <= `${win.to} 23:59:59`) : rows);

/** Follows every numbered page by its number alone and returns the ids in the order shown. */
async function everyPage(query, sort, order, perPage, expectTotal) {
  const ids = [];
  const pages = Math.max(1, Math.ceil(expectTotal / perPage));
  for (let page = 1; page <= pages; page++) {
    const { data, status } = await logs.page(query, { ...LIST, sort, order, perPage, page });
    assert.equal(status, "1");
    assert.equal(data.total, expectTotal, `page ${page} carries the exact total`);
    assert.equal(data.counted, true);
    assert.equal(data.cursor, null);
    assert.equal(data.pagination.total_pages, pages);
    assert.equal(data.rows.length, Math.min(perPage, expectTotal - (page - 1) * perPage));
    ids.push(...data.rows.map((r) => r.id));
  }
  return ids;
}

for (const win of [null, { from: "2026-11-01", to: "2026-11-30" }, { from: "2026-11-15", to: "2026-11-15" }]) {
  for (const sort of ["created_date", "id"]) {
    for (const order of ["desc", "asc"]) {
      test(`every numbered page, ${win ? `${win.from} to ${win.to}` : "the whole log"}, by ${sort} ${order}: each entry once, in order, exact total`, async (t) => {
        const rows = history(1900);
        await counted(t, rows);
        const expected = ordered(inWindow(rows, win), sort, order);
        const ids = await everyPage(win || {}, sort, order, 100, expected.length);
        assert.deepEqual(ids, expected);
      });
    }
  }
}

test("the count is built in fixed slices and afterwards only the newest ids are read", async (t) => {
  const rows = history(1900);
  const calls = await counted(t, rows);
  const build = calls.filter((c) => /GROUP BY h, b/.test(c.sql) && /idx_log_created/.test(c.sql));
  /* 1,836 settled entries: the busy second (a fifth of the log) is one statement, the rest go fifty at a time */
  assert.ok(build.length >= 25, `many slices, not one statement over the log (${build.length})`);
  for (const c of calls) {
    assert.match(c.sql, /\bLIMIT\b/);
    if (/OFFSET/.test(c.sql)) assert.ok(c.replacements.skip <= 100, "no skip is longer than one slice or one page's hour");
  }
  /* every later page: the newest id, the newest ids counted again, the page, its rows - never a rebuild */
  for (const page of [1, 7, 19]) {
    calls.length = 0;
    await logs.page({}, { ...LIST, perPage: 100, page });
    assert.equal(calls.filter((c) => /idx_log_created/.test(c.sql) && /GROUP BY/.test(c.sql)).length, 0, "no rebuild");
    const counting = calls.filter((c) => /GROUP BY h, b/.test(c.sql));
    assert.equal(counting.length, 1);
    assert.ok(counting[0].replacements.to - counting[0].replacements.after <= 64, "only the newest ids are counted again");
    assert.ok(calls.length <= 6, `page ${page} cost ${calls.length} statements`);
  }
});

test("new entries are in the total and on the first page of the very next call", async (t) => {
  const rows = history(700);
  await counted(t, rows);
  assert.equal((await logs.page({}, LIST)).data.total, 700);
  for (let id = 701; id <= 705; id++) rows.push({ ...rows[0], id, created_date: "2026-12-30 23:59:5" + (id - 700) });
  const after = (await logs.page({}, LIST)).data;
  assert.equal(after.total, 705);
  assert.deepEqual(after.rows.slice(0, 5).map((r) => r.id), [705, 704, 703, 702, 701]);
  assert.equal((await logs.page({ from: "2026-12-30", to: "2026-12-30" }, LIST)).data.total, inWindow(rows, { from: "2026-12-30", to: "2026-12-30" }).length);
});

test("a write that appears late under an id already counted is picked up while it is still new", async (t) => {
  const rows = history(700).filter((r) => r.id !== 690);
  await counted(t, rows);
  assert.equal((await logs.page({}, LIST)).data.total, 699);
  rows.push({ ...history(700)[689], created_date: "2026-12-31 08:00:00" }); // id 690 commits after 700 was seen
  const after = (await logs.page({}, LIST)).data;
  assert.equal(after.total, 700);
  assert.equal(after.rows[0].id, 690);
});

test("the newest ids join the settled count once, and the total stays exact through it", async (t) => {
  const rows = history(700);
  let now = 1_000_000;
  await counted(t, rows, () => now);
  for (let round = 0; round < 12; round++) {
    for (let n = 0; n < 37; n++) rows.push({ ...rows[0], id: rows.length + 1, created_date: `2026-12-31 1${round % 10}:00:0${n % 10}` });
    now += tally.SETTLE_LAG_MS + 1; // everything seen so far is now old enough to be final
    const { data } = await logs.page({}, { ...LIST, perPage: 100, page: 1 + (round % 3) });
    assert.equal(data.total, rows.length, `round ${round}`);
    assert.equal((await logs.page({}, { ...LIST, sort: "id", order: "asc", perPage: 100, page: Math.ceil(rows.length / 100) })).data.rows.at(-1).id, rows.length);
  }
  const expected = ordered(rows, "created_date", "desc");
  assert.deepEqual(await everyPage({}, "created_date", "desc", 100, rows.length), expected);
});

test("a page that comes back shorter than the count promised makes the log be counted again", async (t) => {
  const rows = history(700);
  await counted(t, rows);
  const warned = t.mock.method(console, "warn", () => {});
  assert.equal((await logs.page({}, LIST)).data.total, 700);
  /* the table is no longer the one that was counted: entries the count holds are gone from it */
  rows.splice(100, 40);
  const short = (await logs.page({}, { ...LIST, sort: "id", order: "asc", perPage: 100, page: 7 })).data;
  assert.equal(short.rows.length, 60, "the last page holds fewer rows than the count said it would");
  assert.equal(warned.mock.callCount(), 1);
  const healed = (await logs.page({}, { ...LIST, sort: "id", order: "asc", perPage: 100, page: 7 })).data;
  assert.equal(healed.total, 660);
  assert.equal(healed.rows.length, 60);
  assert.equal(warned.mock.callCount(), 1, "and it is counted again once, not on every page");
  assert.deepEqual(await everyPage({}, "id", "asc", 100, 660), ordered(rows, "id", "asc"));
});

test("a table that ends below what was counted is counted again from nothing", async (t) => {
  const rows = history(700);
  await counted(t, rows);
  assert.equal((await logs.page({}, LIST)).data.total, 700);
  rows.length = 300;
  const first = await logs.page({}, LIST);       // still answers, exactly, while the old count is thrown away
  assert.deepEqual([first.status, first.data.total, first.data.rows.length], ["1", 300, 10]);
  assert.ok(await tally.refresh());
  assert.equal((await logs.page({}, LIST)).data.total, 300);
});

test("while the count is being built the first page still answers, and a numbered page is asked to wait", async (t) => {
  const rows = history(700);
  database(t, rows);
  countUnavailable(t);
  const first = await logs.page({}, { ...LIST, perPage: 25 });
  assert.equal(first.status, "1");
  assert.equal(first.data.rows.length, 25);
  assert.deepEqual(first.data.rows.map((r) => r.id), ordered(rows, "created_date", "desc").slice(0, 25));
  assert.equal(first.data.counting, true);
  assert.match(first.data.counting_notice, /Counting the log's entries/);
  assert.equal(first.data.counted, false);
  assert.equal(first.data.total, null);
  const deep = await logs.page({}, { ...LIST, perPage: 25, page: 9 });
  assert.deepEqual([deep.status, deep.code, deep.type], ["0", 503, "log_counting"]);
  /* the walk it fell back to can still be followed with its own position */
  const second = await logs.page({ after: first.data.cursor }, { ...LIST, perPage: 25, page: 2 });
  assert.deepEqual(second.data.rows.map((r) => r.id), ordered(rows, "created_date", "desc").slice(25, 50));
});

test("a count that cannot be built is not tried again on every request", async (t) => {
  const rows = history(700);
  const calls = database(t, rows);
  const inner = sequelize.query.bind(sequelize);
  let failing = true;
  t.mock.method(sequelize, "query", async (sql, options) => {
    if (failing && /GROUP BY h, b/.test(sql)) throw Object.assign(new Error("Query execution was interrupted, maximum statement execution time exceeded"), { errno: 3024 });
    return inner(sql, options);
  });
  let now = 5_000_000;
  tally.reset({ now: () => now });
  const first = await logs.page({}, LIST);
  assert.deepEqual([first.status, first.data.counting, first.data.rows.length], ["1", true, 10]);
  calls.length = 0;
  await logs.page({}, LIST);
  assert.equal(calls.filter((c) => /OFFSET :skip/.test(c.sql) && /idx_log_created/.test(c.sql) && !/WHERE created_date [<>]=? :edge/.test(c.sql)).length, 0, "no second build inside the retry wait");
  failing = false;
  now += 16_000;
  assert.ok(await tally.refresh(), "once the wait is over it is built");
  assert.equal((await logs.page({}, LIST)).data.total, 700);
});

test("a count handed out earlier cannot be read after the count has moved on", async (t) => {
  const rows = history(700);
  let now = 9_000_000;
  await counted(t, rows, () => now);
  const old = await tally.current(1000);
  assert.equal(tally.sum(old.hours(null)), 700);
  for (let n = 0; n < 200; n++) rows.push({ ...rows[0], id: rows.length + 1, created_date: "2026-12-31 10:00:00" });
  now += tally.SETTLE_LAG_MS + 1;
  const next = await tally.current(1000);
  assert.equal(tally.sum(next.hours(null)), 900);
  assert.throws(() => old.hours(null), (e) => e.type === "log_counting");
  assert.throws(() => old.blocks(null), (e) => e.type === "log_counting");
});

test("many people opening the log at once share one count", async (t) => {
  const rows = history(700);
  const calls = await counted(t, rows);
  calls.length = 0;
  const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => logs.page({}, { ...LIST, page: 1 + (i % 4) })));
  for (const a of answers) assert.equal(a.data.total, 700);
  const highs = calls.filter((c) => /ORDER BY id DESC LIMIT 1/.test(c.sql) && !/WHERE/.test(c.sql)).length;
  assert.ok(highs <= 3, `the newest id was read ${highs} times for twelve requests`);
});

test("a page past the end is empty, exact and reads no rows", async (t) => {
  const rows = history(300);
  const calls = await counted(t, rows);
  calls.length = 0;
  const { data } = await logs.page({}, { ...LIST, page: 999999 });
  assert.deepEqual([data.rows.length, data.total, data.pagination.total_pages], [0, 300, 30]);
  assert.equal(calls.filter((c) => /ORDER BY (created_date|id) (ASC|DESC)(, id (ASC|DESC))? LIMIT :limit/.test(c.sql)).length, 0);
});

test("an empty log and a day with nothing in it answer zero, not an error", async (t) => {
  await counted(t, []);
  const empty = (await logs.page({}, LIST)).data;
  assert.deepEqual([empty.total, empty.rows.length, empty.counted], [0, 0, true]);
  const rows = history(300);
  await counted(t, rows);
  const quiet = (await logs.page({ from: "2031-01-01", to: "2031-01-02" }, LIST)).data;
  assert.deepEqual([quiet.total, quiet.rows.length], [0, 0]);
});

test("a filter over the whole log is numbered while the log is small, its size read from the count and not from the table", async (t) => {
  const rows = history(700);
  for (const r of rows) if (r.id % 4 === 0) r.log_type = "Payment failed";
  const calls = await counted(t, rows);
  calls.length = 0;
  const expected = ordered(rows.filter((r) => r.log_type === "Payment failed"), "created_date", "desc");
  assert.deepEqual(await everyPage({ log_type: "Payment failed" }, "created_date", "desc", 25, expected.length), expected);
  assert.deepEqual(await everyPage({ log_type: "Payment failed" }, "id", "asc", 25, expected.length), expected.toSorted((a, b) => a - b));
  assert.equal(calls.filter((c) => c.sql.includes(") AS part")).length, 0, "the range was never measured by a statement");
});

test("the same filter over a log too large to count outright is walked, a fixed amount at a time", async (t) => {
  const rows = history(1900);
  for (const r of rows) if (r.id % 4 === 0) r.log_type = "Payment failed";
  const calls = await counted(t, rows);
  calls.length = 0;
  const first = (await logs.page({ log_type: "Payment failed" }, { ...LIST, perPage: 25 })).data;
  assert.equal(first.counted, false);
  assert.equal(first.reads_by, "scan");
  assert.ok(first.cursor, "it hands back a position to carry on from");
  assert.equal(calls.filter((c) => /\*\/ COUNT\(\*\) AS n FROM/.test(c.sql)).length, 0, "the matches were never counted over the table");
  const expected = ordered(rows.filter((r) => r.log_type === "Payment failed"), "created_date", "desc");
  assert.deepEqual(first.rows.map((r) => r.id), expected.slice(0, first.rows.length));
});
