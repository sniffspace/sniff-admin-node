// Page builder P1.2 (owner's go, 9 December 2026): the Sequelize models of dtm_page and the two new
// tables, dtm_page_media and dtm_page_redirect. The tables belong to
// sniff-node/scripts/page-builder-tables-2026-12-09.sql; the models only describe them. Pinned here:
// every column with its type, limit, NULL rule and default exactly as the database holds them (read
// from information_schema on the local database on 9 December 2026, after the owner ran that file);
// no model declares an index; nothing in this server can sync them; creating a row through a model
// never names a column the database fills in itself, and refuses a row that leaves out a column the
// database has no default for (outside strict mode the server would quietly write a zero date).
// Nothing reaches a database: a recorder stands in for sequelize.query.
const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const { sequelize } = require("../src/bootstrap/database");
const models = require("../src/models/page.models");

const { Page, PageMedia, PageRedirect } = models;

/*
 * [column, type as information_schema shows it, NULL allowed, the database's default, the model's
 * blank where the database has none]. The fifth value is set only for dtm_page's older columns that
 * every builder row leaves blank (design section 9.2).
 */
const PAGE_COLUMNS = [
  ["id", "int", false, null],
  ["slug", "varchar(500)", false, null],
  ["name", "varchar(500)", false, null],
  ["description", "mediumtext", false, null, ""],
  ["image_name", "varchar(500)", false, null, ""],
  ["image_title", "varchar(100)", false, null, ""],
  ["image_alt", "varchar(100)", false, null, ""],
  ["gallery_image", "mediumtext", false, null, ""],
  ["meta_title", "varchar(100)", false, null, ""],
  ["meta_description", "varchar(200)", false, null, ""],
  ["meta_keyword", "varchar(200)", false, null, ""],
  ["sort_order", "int", false, null, 0],
  ["status", "enum('0','1')", false, null, "0"],
  ["created_date", "datetime", false, null],
  ["updated_date", "datetime", false, null],
  ["user_id", "int", false, null],
  ["image2", "varchar(100)", false, null, ""],
  ["kind", "varchar(20)", false, "old_page"],
  ["entry_key", "varchar(100)", true, null],
  ["parent_id", "int", true, null],
  ["state", "varchar(20)", false, ""],
  ["version_no", "int unsigned", false, 0],
  ["lock_version", "int unsigned", false, 0],
  ["content_type", "varchar(20)", false, ""],
  ["schema_version", "smallint unsigned", false, 0],
  ["content", "longtext", true, null],
  ["content_bytes", "int unsigned", false, 0],
  ["content_hash", "char(64)", true, null],
  ["serve_from_builder", "tinyint(1)", false, 0],
  ["access_rule", "varchar(20)", false, "everyone"],
  ["header_id", "int", true, null],
  ["footer_id", "int", true, null],
  ["publish_at", "datetime", true, null],
  ["published_date", "datetime", true, null],
  ["published_by", "int", true, null],
  ["restored_from_id", "int", true, null],
  ["note", "varchar(255)", true, null],
  ["editing_by", "int", true, null],
  ["editing_since", "datetime", true, null],
  ["updated_by", "int", true, null],
  ["deleted_date", "datetime", true, null],
  ["main_entry", "varchar(130)", true, null],
  ["page_address", "varchar(500)", true, null],
  ["open_draft_of", "int", true, null],
];
const MEDIA_COLUMNS = [
  ["id", "bigint unsigned", false, null],
  ["storage_key", "varchar(255)", false, null],
  ["public_url", "varchar(500)", false, null],
  ["mime_type", "varchar(100)", false, null],
  ["file_bytes", "int unsigned", false, null],
  ["width", "int unsigned", true, null],
  ["height", "int unsigned", true, null],
  ["content_hash", "char(64)", false, null],
  ["sizes", "longtext", true, null],
  ["alt_text", "varchar(255)", false, ""],
  ["title", "varchar(150)", false, ""],
  ["uploaded_by", "int", false, null],
  ["uploaded_date", "datetime", false, null],
  ["deleted_date", "datetime", true, null],
];
const REDIRECT_COLUMNS = [
  ["id", "bigint unsigned", false, null],
  ["from_path", "varchar(255)", false, null],
  ["to_page_id", "int", true, null],
  ["to_path", "varchar(500)", true, null],
  ["status_code", "smallint unsigned", false, 301],
  ["created_from", "varchar(20)", false, "manual"],
  ["created_by", "int", false, null],
  ["created_date", "datetime", false, null],
  ["deleted_date", "datetime", true, null],
];
const TABLES = [
  ["dtm_page", () => Page, PAGE_COLUMNS],
  ["dtm_page_media", () => PageMedia, MEDIA_COLUMNS],
  ["dtm_page_redirect", () => PageRedirect, REDIRECT_COLUMNS],
];
// The columns the database fills in itself (STORED generated columns that carry the unique keys).
const FILLED_BY_DATABASE = ["main_entry", "page_address", "open_draft_of"];

/**
 * A model attribute's type as information_schema writes it. A datetime is kept as its Sydney
 * wall-clock text, so the model names it a 19-character string.
 *
 * @param {string} column - The column's name.
 * @param {object} attribute - The model's attribute.
 * @returns {string} For example "varchar(500)", "int unsigned" or "datetime".
 */
function typeOf(column, attribute) {
  if (models.WALL_CLOCK_COLUMNS.has(column)) return attribute.type.toSql() === "VARCHAR(19)" ? "datetime" : `not wall-clock text: ${attribute.type.toSql()}`;
  // ENUM writes its values through the dialect's own quoting.
  return attribute.type.toSql({ escape: (value) => sequelize.escape(value) }).toLowerCase().replace(/^integer/, "int").replace(/, /g, ",");
}

let restoreQuery = null;
afterEach(() => {
  if (restoreQuery) restoreQuery();
  restoreQuery = null;
});

/**
 * Puts a recorder in place of sequelize.query for one test.
 *
 * @returns {Array<{sql: string, values: object}>} What reached the recorder.
 */
function recordQueries() {
  const seen = [];
  const original = sequelize.query;
  sequelize.query = async (sql, options = {}) => {
    seen.push({ sql: String(sql && sql.query ? sql.query : sql), values: options.instance ? { ...options.instance.dataValues } : null });
    // An INSERT answers with the row it wrote, as the mysql dialect does.
    return [options.instance || {}, 1];
  };
  restoreQuery = () => {
    sequelize.query = original;
  };
  return seen;
}

test("P1.2: each model is its table, column for column, as the database holds it", () => {
  for (const [table, modelOf, expected] of TABLES) {
    const model = modelOf();
    assert.equal(model.getTableName(), table);
    const actual = Object.entries(model.rawAttributes).map(([column, attribute]) => {
      const def = attribute.defaultValue === undefined ? null : attribute.defaultValue;
      return [column, typeOf(column, attribute), attribute.allowNull !== false, def];
    });
    const wanted = expected.map(([column, type, nullable, dbDefault, blank]) => [column, type, nullable, blank === undefined ? dbDefault : blank]);
    assert.deepEqual(actual, wanted, `${table}: the model differs from the table`);
    assert.equal(model.rawAttributes.id.primaryKey, true, `${table}: id is the primary key`);
    assert.equal(model.rawAttributes.id.autoIncrement, true, `${table}: the database numbers the rows`);
  }
});

test("P1.2: no model declares an index, so nothing that syncs can ever add one", () => {
  for (const [table, modelOf] of TABLES) {
    const model = modelOf();
    assert.deepEqual(model.options.indexes, [], `${table}: indexes belong to the SQL file`);
    for (const [column, attribute] of Object.entries(model.rawAttributes)) {
      assert.ok(!attribute.unique && !attribute.index, `${table}.${column} declares a key`);
    }
  }
});

test("P1.2: nothing in this server can change these tables: sync, alter included, sends no statement", async () => {
  const seen = recordQueries();
  for (const [, modelOf] of TABLES) await modelOf().sync({ alter: true });
  await sequelize.sync({ alter: true });
  assert.deepEqual(seen, []);
});

test("P1.2: a row created through a model must name every column the database has no default for", async () => {
  const required = {
    dtm_page: ["slug", "name", "created_date", "updated_date", "user_id"],
    dtm_page_media: ["storage_key", "public_url", "mime_type", "file_bytes", "content_hash", "uploaded_by", "uploaded_date"],
    dtm_page_redirect: ["from_path", "created_by", "created_date"],
  };
  for (const [table, modelOf] of TABLES) {
    await assert.rejects(modelOf().build({}).validate(), (error) => {
      assert.deepEqual(error.errors.map((item) => item.path).sort(), [...required[table]].sort(), `${table}: the columns a new row must name`);
      return true;
    });
  }
});

test("P1.2: creating a page row fills the older columns' blanks, keeps the wall-clock text and never names a column the database fills in", async () => {
  const seen = recordQueries();
  await Page.create({ kind: "page", entry_key: "about", slug: "about-us", name: "About Us", state: "unpublished", content_type: "edits", created_date: "2026-12-09 14:03:15", updated_date: "2026-12-09 14:03:15", user_id: 5 });
  assert.equal(seen.length, 1);
  const [insert] = seen;
  assert.match(insert.sql, /^INSERT INTO `dtm_page` /);
  for (const column of FILLED_BY_DATABASE) {
    assert.ok(!insert.sql.includes(`\`${column}\``), `${column} is filled in by the database`);
  }
  // Every older NOT NULL column without a default is named, so the server never writes a zero date or a missing value.
  for (const [column, , nullable, dbDefault] of PAGE_COLUMNS) {
    if (column === "id" || nullable || dbDefault !== null) continue;
    assert.ok(insert.sql.includes(`\`${column}\``), `${column} must be written`);
  }
  assert.equal(insert.values.created_date, "2026-12-09 14:03:15");
  assert.equal(insert.values.updated_date, "2026-12-09 14:03:15");
  assert.equal(insert.values.description, "");
  assert.equal(insert.values.status, "0");
  assert.equal(insert.values.sort_order, 0);
});

test("P1.2: the builder's columns of dtm_page are named in one place", () => {
  const builder = PAGE_COLUMNS.slice(PAGE_COLUMNS.findIndex(([column]) => column === "kind")).map(([column]) => column);
  assert.deepEqual([...models.BUILDER_COLUMNS], builder);
  assert.deepEqual([...models.FILLED_BY_DATABASE], FILLED_BY_DATABASE);
});
