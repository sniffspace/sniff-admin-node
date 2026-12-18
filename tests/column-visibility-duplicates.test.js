const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { sequelize } = require("../src/bootstrap/database");
const store = require("../src/modules/columns/columns.store");

const list = "customers.view:customers";
const personal = store.prefix("user", 12);
const role = store.prefix("role", 7);

/**
 * Runs the store's actual select against synthetic duplicate rows without connecting to MySQL.
 * @param {object} t - Node test context.
 * @param {Array[]} rows - Configuration IDs, scoped keys and stored values.
 * @param {string} [candidate] - Proposed preference key for the storage limit check.
 * @returns {Promise<object>} Snapshot and number of rows returned by the single query.
 */
async function readFixture(t, rows, candidate) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const fixture = "WITH dtm_configuration(id, config_key, config_value) AS (VALUES " + rows.map(() => "(?, ?, ?)").join(", ") + ") ";
  let count;
  const query = t.mock.method(sequelize, "query", async (sql, { replacements }) => {
    assert.match(sql, /^SELECT config_key, config_value FROM dtm_configuration/);
    const result = db.prepare(fixture + sql).all(replacements, ...rows.flat());
    count = result.length;
    return [result];
  });
  const snapshot = await store.read(12, 7, ["customers.view", "dogs.view"], candidate);
  assert.equal(query.mock.callCount(), 1);
  return { snapshot, count };
}

test("the newest reset, role default and switch win independently, regardless of row order", async t => {
  const { snapshot, count } = await readFixture(t, [
    [12, personal + list, "null"],
    [3, personal + list, '["email"]'],
    [10, role + list, '["status"]'],
    [5, role + list, '["email"]'],
    [7, "admin.columns.enabled", "0"],
    [6, "admin.columns.enabled", "1"],
    [13, store.prefix("user", 13) + list, '["id"]'],
    [14, store.prefix("role", 8) + list, '["id"]'],
  ]);
  assert.deepEqual(snapshot, { enabled: false, personal: {}, defaults: { [list]: ["status"] } });
  assert.equal(count, 3);
});

test("128 revisions of the same list use one storage slot and leave room for a second list", async t => {
  const rows = Array.from({ length: 128 }, (_, i) => [i + 1, personal + list, i === 127 ? "[]" : '["email"]']);
  const { snapshot, count } = await readFixture(t, rows, personal + "dogs.view:dogs");
  assert.deepEqual(snapshot, { enabled: true, personal: { [list]: [] }, defaults: {} });
  assert.equal(count, 1);
});
