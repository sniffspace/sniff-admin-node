const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { sequelize } = require("../src/bootstrap/database");
const helper = require("../src/modules/logs/logs.helper");
const exporter = require("../src/modules/logs/logs.export");
const validator = require("../src/modules/logs/logs.validator");
const { database, records, walkOnly, LIST, RANGE } = require("./logs-scale.fixture.cjs");


test("a busy indexed date fills the chosen page size across index reads and counts the last page once", async (t) => {
  const rows = records(545);
  database(t, rows);
  for (const perPage of [25, 100]) {
    let after;
    const ids = [];
    const lastPage = Math.ceil(rows.length / perPage);
    for (let page = 1; page <= lastPage; page++) {
      const { data } = await helper.page({ ...RANGE, after }, { ...LIST, page, perPage });
      assert.equal(data.rows.length, Math.min(perPage, rows.length - ids.length), `Page ${page}, size ${perPage}`);
      ids.push(...data.rows.map(row => row.id));
      after = data.cursor;
      if (page === lastPage) {
        assert.equal(data.total, rows.length);
        assert.equal(data.total_pages, lastPage);
        assert.equal(data.pagination.total_pages, lastPage);
        assert.equal(data.pagination.next_page, null);
      }
    }
    assert.equal(new Set(ids).size, rows.length);
  }
});

test("a narrow-date CSV applies the same rare search as the list", async (t) => {
  const stored = { id: 1, created_date: "2026-12-01 12:00:00", description: "unrelated" };
  t.mock.method(sequelize, "query", async (sql) => {
    if (sql.includes(" LIKE ")) return [[], []];
    return [[stored], []];
  });
  const filters = { from: "2026-12-01", search: "absent-needle" };
  const list = await helper.page(filters, { page: 1, perPage: 25, sort: "created_date", order: "desc" });
  const plan = helper.prepareExport(filters).data;
  const response = new EventEmitter();
  const lines = [];
  response.write = (line) => { lines.push(line); return true; };
  response.end = () => {};
  await exporter.writeExport(response, plan, row => helper.listRow(row, { revealed: false }), () => false);
  assert.deepEqual(list.data.rows, []);
  assert.doesNotMatch(lines.join(""), /unrelated/);
});

test("an impossible Sydney date is rejected before the database", () => {
  for (const value of ["2026-02-29", "2026-04-31", "2026-00-05", "2026-13-01"]) {
    assert.ok(validator.list.validate({ from: value }).error, value);
  }
  assert.equal(validator.list.validate({ from: "2024-02-29" }).error, undefined);
});

test("every row carries its outcome independently from its event family", () => {
  for (const [kind, message, tone] of [
    ["api:refund", "The request could not be completed.", "danger"],
    ["Payment captured", "", "success"], ["Booking draft", "", "info"],
    ["Verification pending", "", "warning"], ["api:login", "Request received.", "neutral"],
    ["Unrecognised event", "", "violet"], ["Booking cancelled", "", "neutral"],
  ]) {
    const row = helper.listRow({ id: 1, log_type: kind, description: message }, { revealed: false });
    assert.equal(row.status.tone, tone, kind);
    assert.ok(row.status.label);
  }
});

test("every position the list hands out is short enough to be carried back in the address", async (t) => {
  /* A selection that most of the log matches used to pack its whole block of ids into the signed
     position, so a dense search produced a 7,712 character cursor - longer than the list accepts,
     which made Next page fail with "open the first page again". The position has to stay inside
     that limit for every selection, and whatever LOG_SCAN_SPAN is set to. */
  database(t, records(3000));
  for (const query of [{ ...RANGE, search: "recorded" }, { ...RANGE, user_type: "host" }, { ...RANGE }]) {
    let after;
    for (let page = 1; page <= 4; page++) {
      const result = await helper.page(after ? { ...query, after } : query, { ...LIST, perPage: 25, page });
      assert.equal(result.status, "1");
      for (const name of ["cursor", "previous_cursor", "first_cursor", "snapshot"]) {
        const token = result.data[name];
        if (!token) continue;
        const { error } = validator.list.validate({ ...query, after: token });
        assert.equal(error?.message, undefined, `the ${name} of page ${page} is ${token.length} characters and the list refused it`);
      }
      after = result.data.cursor;
      if (!after) break;
    }
  }
});

for (const sort of ["created_date", "id"]) for (const order of ["desc", "asc"]) {
test(`a filtered search the engine can count shows the numbered pages every other list shows, ${sort} ${order}`, async (t) => {
  /* The probe can only count the window's entries, so a search matching a few hundred of a few
     thousand used to fall to the walk and its pager could offer no more than "Page 2". */
  const rows = records(2700);
  database(t, rows);
  const query = { ...RANGE, search: "literal" };
  const expected = rows.filter(r => r.description.includes("literal")).length;
  assert.ok(expected > 25 && expected < 512, `the fixture must hold a countable number of matches, not ${expected}`);
  const first = await helper.page(query, { ...LIST, perPage: 25, sort, order, page: 1 });
  assert.equal(first.status, "1");
  assert.equal(first.data.total, expected);
  assert.equal(first.data.counted, true);
  const pages = Math.ceil(expected / 25);
  assert.equal(first.data.total_pages, pages);
  assert.equal(first.data.pagination.page_label, `Page 1 of ${pages.toLocaleString("en-AU")}`);
  assert.deepEqual(first.data.pagination.pages.filter(Boolean).slice(0, 2), [1, 2]);
  assert.ok(first.data.pagination.pages.includes(pages), "the last page is offered, as in every other list");
  assert.equal(first.data.cursor, null, "a counted selection needs no position: its page number is enough");
  /* any page is reachable by its number alone, not only the next one */
  for (const page of [2, Math.ceil(pages / 2), pages]) {
    const later = await helper.page(query, { ...LIST, perPage: 25, sort, order, page });
    assert.equal(later.status, "1", `page ${page}: ${later.message}`);
    assert.equal(later.data.total, expected);
    assert.equal(later.data.pagination.page_label, `Page ${page} of ${pages}`);
    assert.equal(later.data.rows.length, page === pages ? expected - (pages - 1) * 25 : 25);
  }
  /* every row once, in the order asked for, however many pages it took */
  const seen = [];
  for (let page = 1; page <= pages; page++) {
    const answer = await helper.page(query, { ...LIST, perPage: 25, sort, order, page });
    seen.push(...answer.data.rows.map(r => Number(r.id)));
  }
  const wanted = rows.filter(r => r.description.includes("literal")).sort((a, b) =>
    (order === "asc" ? 1 : -1) * ((sort === "id" ? 0 : a.created_date.localeCompare(b.created_date)) || a.id - b.id)).map(r => r.id);
  assert.deepEqual(seen, wanted);
});
}

test("when that count cannot finish in time the list still answers, by walking as before", async (t) => {
  const rows = records(2700);
  database(t, rows);
  walkOnly(t);
  const result = await helper.page({ ...RANGE, search: "literal" }, { ...LIST, perPage: 25, page: 1 });
  assert.equal(result.status, "1");
  assert.equal(result.data.rows.length, 25);
  assert.equal(result.data.counted, false, "an unfinished count must not be reported as a total");
  assert.equal(result.data.total, null);
  assert.ok(result.data.cursor, "the walk hands out its own next position");
  assert.match(result.data.searched.message, /index entries/);
});

test("a read that fails for any other reason is never mistaken for a count that ran out of time", async (t) => {
  const rows = records(2700);
  database(t, rows);
  walkOnly(t, new Error("Unknown column 'nope' in 'where clause'"));
  await assert.rejects(() => helper.page({ ...RANGE, search: "literal" }, { ...LIST, perPage: 25, page: 1 }), /Unknown column/);
});
