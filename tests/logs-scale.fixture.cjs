const { DatabaseSync } = require("node:sqlite");
const { EventEmitter } = require("node:events");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const logs = require("../src/modules/logs/logs.helper");
const exporter = require("../src/modules/logs/logs.export");
const tally = require("../src/modules/logs/logs.tally");
const ranked = require("../src/modules/logs/logs.ranked");
const subject = require("../src/modules/logs/logs.about");

const LIST = { page: 1, perPage: 10, sort: "created_date", order: "desc" };
const RANGE = { from: "2026-10-01", to: "2026-12-31" };
const columns = "id user_id user_name user_type user job_id device space_name changes_in_column log_type description created_date save_old_data save_new_data json_format device_request".split(" ");

/** Produces tied times with ids deliberately out of chronological order.
 * @param {number} count - Number of fixture entries.
 * @returns {object[]} Synthetic audit events.
 */
function records(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1, user_id: i % 5 ? 7 : 8, user_type: i % 5 ? "host" : "admin", user_name: "Test fixture",
    job_id: i % 7, log_type: i % 3 ? "Booking completed" : "Payment failed",
    description: i % 9 ? "recorded" : "literal 50%_! \\ path", created_date: "2026-12-01 12:00:" + String(i % 4).padStart(2, "0"),
  }));
}

/** Makes the reads that measure and count a filtered selection fail, the way a selection too
 * wide to count outright fails on the real log. What follows is the ordinary bounded walk.
 *
 * @param {object} t - Node test context.
 * @param {Error} [error] - What that read should throw; its own deadline by default.
 * @returns {void}
 */
function walkOnly(t, error) {
  const thrown = error || Object.assign(new Error("Query execution was interrupted, maximum statement execution time exceeded"), { errno: 3024 });
  const inner = sequelize.query.bind(sequelize);
  t.mock.method(sequelize, "query", async (sql, options) => {
    if (String(sql).includes(") AS part") || /COUNT\(\*\) AS n FROM dtm_log FORCE INDEX \(\w+\) WHERE/.test(String(sql))) throw thrown;
    return inner(sql, options);
  });
}

/** Makes the kept count unavailable, the way it is while it is still being built.
 *
 * @param {object} t - Node test context.
 * @returns {void}
 */
function countUnavailable(t) {
  t.mock.method(tally, "current", async () => null);
}

/* The tables an entry can point at, with the only columns the log reads from each. */
const OTHER_TABLES = { dtm_spaces: ["id", "space_id", "name"], dtm_dogs: ["id", "name"], dtm_booking: ["id", "booking_id"] };

/** Executes the real predicates over a read-only in-memory relation, without creating a table.
 * @param {object} t - Node test context.
 * @param {object[]} data - Writable fixture array so a test can simulate an append.
 * @param {object} [others] - Rows of the other tables an entry can point at: dtm_spaces, dtm_dogs, dtm_booking.
 * @returns {object[]} SQL and parameter history.
 */
function database(t, data, others = {}) {
  const db = new DatabaseSync(":memory:");
  const calls = [];
  /* Each test has its own log, so nothing counted or remembered for another may be carried into it. */
  tally.reset();
  ranked.reset();
  subject.reset();
  db.function("IF", (flag, a, b) => flag ? a : b);
  t.after(() => db.close());
  t.mock.method(sequelize, "query", async (sql, { replacements = {} } = {}) => {
    assert.match(sql, /SELECT \/\*\+ MAX_EXECUTION_TIME\(\d+\)/);
    assert.match(sql, /\bLIMIT\b/);
    /* The name of what an entry is about is read from that record's own small table; the log
       itself is never read without one of its three indexes. */
    const other = /FROM (dtm_spaces|dtm_dogs|dtm_booking)\b/.exec(sql)?.[1];
    assert.equal(/\bdtm_log\b/.test(sql), !other, "one table a statement");
    if (!other) assert.match(sql, /FORCE INDEX \((PRIMARY|idx_log_user|idx_log_created)\)/);
    /* A skip is allowed only as a bound value, never written into the statement: the code that
       builds it is the one place that knows the skip cannot pass one hour, one id block or one
       measured index range. */
    if (/\bOFFSET\b/.test(sql)) {
      assert.match(sql, /\bOFFSET :skip\b/);
      assert.equal(sql.match(/\bOFFSET\b/g).length, 1);
      assert.ok(Number.isInteger(replacements.skip) && replacements.skip >= 0, "the skip is a whole number");
    }
    calls.push({ sql, replacements });
    const params = { ...replacements, fixtureRows: JSON.stringify(other ? others[other] || [] : data) };
    let statement = sql.replace(/FORCE INDEX \(\w+\)/g, "").replace(/LEFT\((\w+), (\d+)\)/g, "substr($1, 1, $2)").replace(/CHAR_LENGTH/g, "length");
    if (params.ids) {
      statement = statement.replace(":ids", params.ids.map((id, i) => { params["v" + i] = id; return ":v" + i; }).join(","));
      delete params.ids;
    }
    const fields = (other ? OTHER_TABLES[other] : columns).map(c => `json_extract(value, '$.${c}') AS ${c}`);
    const stmt = db.prepare(`WITH ${other || "dtm_log"} AS (SELECT ${fields.join(", ")} FROM json_each(:fixtureRows)) ${statement}`);
    stmt.setAllowUnknownNamedParameters(true);
    return [stmt.all(params), []];
  });
  return calls;
}
async function csv(filters) {
  const res = new EventEmitter(), lines = [];
  res.write = text => { lines.push(text); return true; };
  res.end = () => {};
  await exporter.writeExport(res, logs.prepareExport(filters).data, row => logs.listRow(row, {revealed:false}), () => false);
  const text = lines.join("");
  return { text, ids: [...text.matchAll(/^"#(\d+)"/gm)].map(m => Number(m[1])), next: /^"# continuation","([^"]+)"/m.exec(text)?.[1] };
}
module.exports = { records, database, walkOnly, countUnavailable, csv, LIST, RANGE };
