const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { sequelize } = require("../src/bootstrap/database");
const store = require("../src/modules/columns/columns.store");

test("column reads join scoped latest ids without an outer scan of unrelated configuration", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE dtm_configuration (id INTEGER PRIMARY KEY, config_key TEXT COLLATE NOCASE, config_value TEXT);
    CREATE INDEX fixture_keys ON dtm_configuration (config_key);
    WITH RECURSIVE unrelated(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM unrelated WHERE id < 5000)
    INSERT INTO dtm_configuration SELECT id, 'admin.columns.user.' || (1000 + id) || '.customers.view:customers', '["mobile"]' FROM unrelated;
    INSERT INTO dtm_configuration(config_key, config_value) VALUES
      ('admin.columns.user.12.customers.view:customers','["name"]'),
      ('admin.columns.role.7.customers.view:customers','["dog"]'),
      ('admin.columns.user.12.customers.view:customers','["email"]'),
      ('admin.columns.enabled','1');
  `);
  const mock = t.mock.method(sequelize, "query", async (sql, { replacements }) => {
    // MySQL materialised the old IN subquery but still visited every configuration row outside it.
    assert.doesNotMatch(sql, /\bIN\s*\(\s*SELECT\s+MAX\(/i);
    const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(replacements);
    assert.ok(plan.some(row => /SEARCH dtm_configuration USING INTEGER PRIMARY KEY/.test(row.detail)));
    const rows = db.prepare(sql).all(replacements);
    assert.equal(rows.length, 3);
    return [rows];
  });
  const list = "customers.view:customers";
  const result = await store.read(12, 7, ["customers.view"]);
  assert.deepEqual(result, { enabled: true, defaults: { [list]: ["dog"] }, personal: { [list]: ["email"] } });
  assert.equal(mock.mock.callCount(), 1);
});
