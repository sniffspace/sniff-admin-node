const test = require("node:test");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const helper = require("../src/modules/pages/pages.helper");
const { directory } = require("../src/modules/pages/pages.directory");
const paging = { page: 1, perPage: 25, offset: 0, limit: 25, sort: "position", order: "asc" };

test("Pages lists the next scheduled revision, current draft and total in the same read", async t => {
  const reads = [];
  t.mock.method(sequelize, "query", async (sql, { replacements }) => {
    if (!sql.includes("page_directory")) return [[]];
    reads.push({ sql, replacements });
    if (sql.includes("SELECT COUNT(*) AS total")) return [[{ total: 28 }]];
    return [[{ screen_key: "parks", main_id: 11, page_name: "Parks", page_path: "/parks", editor: "blocks",
      page_group: "Content pages", position: -11, main_state: "published", live_version: 3, draft_id: 99,
      draft_version: 5, draft_revision: 2, scheduled_version: 4, scheduled_at: "2027-01-11 14:00:00", directory_total: 28 }]];
  });
  const result = await helper.list({ status: "scheduled" }, paging, { includeBlocks: true });
  assert.equal(reads.length, 1);
  assert.match(reads[0].sql, /scheduled_at IS NOT NULL/);
  assert.match(reads[0].sql, /publish_at <= :now/);
  assert.match(reads[0].sql, /COUNT\(\*\) OVER\(\)/);
  assert.ok(reads[0].replacements.now);
  const [row] = result.data.rows;
  assert.equal(result.data.total, 28);
  assert.equal(row.status, "scheduled");
  assert.equal(row.scheduled_at, "2027-01-11 14:00:00");
  assert.equal(row.live.version, 3);
  assert.equal(row.draft_token, "5.2");
  assert.equal(row.removable, true);
});

test("a page beyond the last one still reports the exact matching count", async t => {
  t.mock.method(sequelize, "query", async sql => sql.includes("SELECT COUNT(*) AS total") ? [[{total: 28}]] : [[]]);
  const page = await directory({}, { ...paging, offset: 50 });
  assert.deepEqual(page, { found: [], total: 28 });
});

test("Trash returns the confirmation timestamp and protects the homepage", async t => {
  t.mock.method(sequelize, "query", async sql => {
    if (sql.includes("SELECT COUNT(*) AS total")) return [[{total: 1}]];
    if (sql.includes("page_directory")) return [[{ screen_key: "home", main_id: 1, editor: "blocks", page_path: "/",
      position: 0, deleted_date: "2026-12-15 18:20:00", directory_total: 1 }]];
    return [[]];
  });
  const result = await helper.list({ state: "bin" }, paging, { includeBlocks: true });
  const [row] = result.data.rows;
  assert.equal(row.trashed_at, "2026-12-15 18:20:00");
  assert.equal(row.removable, false);
  assert.equal(row.draft_token, "none");
});
