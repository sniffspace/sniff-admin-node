// A real SQL engine for the Finance tests: an in-memory SQLite holding the dtm_* tables the payout,
// invoice, correction and ledger queries read, answering sequelize.query in their place, so a month
// window, a sum or a "mark as paid" is EXECUTED, not matched as text (BUG-3326).
//
// Stored TIMESTAMP values are kept as the text this service's "+00:00" connection reads, and handed
// back as Date objects the way mysql2 hands them back (a zero date comes back as an Invalid Date).
// SQLite lacks a few MySQL words; each one is translated below and nothing else in the SQL changes:
//   - "<column> + INTERVAL CAST(<n> AS SIGNED) MINUTE"  ->  datetime(<column>, <n> || ' minutes')
//   - "UTC_TIMESTAMP()"                                 ->  the (mockable) clock's UTC text
//   - "FOR UPDATE"                                      ->  nothing (one connection, nothing to lock)
//   - GET_LOCK / RELEASE_LOCK                           ->  "got it"
//   - MONTH() / YEAR()                                  ->  the same functions, added to SQLite
// A query SQLite cannot run and the test does not care about is answered from `canned` instead.
// Not named *.test.js, so the runner skips it.
const { DatabaseSync } = require("node:sqlite");
const { sequelize } = require("../src/bootstrap/database");

const SCHEMA = `
  CREATE TABLE dtm_transaction (id INTEGER PRIMARY KEY AUTOINCREMENT, userid INTEGER, booking_id TEXT, type TEXT,
    description TEXT, amount NUMERIC, liablities_amount NUMERIC DEFAULT 0, balance NUMERIC DEFAULT 0, is_paid TEXT DEFAULT '0',
    paid_date TEXT, booking_date TEXT, created_date TEXT, user_time_zone TEXT);
  CREATE TABLE dtm_dog_transaction (id INTEGER PRIMARY KEY AUTOINCREMENT, userid INTEGER, booking_id TEXT, type TEXT,
    description TEXT, amount NUMERIC, balance NUMERIC DEFAULT 0, booking_date TEXT, created_date TEXT, user_time_zone TEXT,
    is_receipt TEXT DEFAULT '0', receipt_id TEXT);
  CREATE TABLE dtm_booking (id INTEGER PRIMARY KEY, booking_id TEXT, space_id INTEGER, space_owner_id INTEGER, user_id INTEGER,
    booking_date TEXT, space_address TEXT, sniffspace_fee NUMERIC, service_fee NUMERIC, sub_total NUMERIC, booking_time_zone TEXT,
    booking_status TEXT, is_deleted INTEGER);
  CREATE TABLE dtm_booking_logs (id INTEGER PRIMARY KEY, booking_id INTEGER, user_id INTEGER, action TEXT, metadata TEXT);
  CREATE TABLE dtm_user (id INTEGER PRIMARY KEY, firstname TEXT, middlename TEXT, lastname TEXT, accountid TEXT, abn TEXT,
    business_name TEXT, email TEXT, mobile TEXT, usertimezone TEXT);
  CREATE TABLE dtm_spaces (id INTEGER PRIMARY KEY, userid INTEGER, name TEXT, state TEXT, latitude NUMERIC, longitude NUMERIC);
  CREATE TABLE dtm_customer_withdraw_methods (id INTEGER PRIMARY KEY, userid INTEGER, is_default TEXT, display_data TEXT,
    method_code TEXT, created_date TEXT, updated_date TEXT);
`;

/* Columns mysql2 would hand back as Date objects (TIMESTAMP, DATETIME, DATE and their aliases). */
const DATE_KEYS = new Set(["booking_date", "paid_date", "created_date", "updated_date", "paid_at", "bank_created", "bank_updated", "debit_day", "period_day"]);

/**
 * The UTC text ("YYYY-MM-DD HH:mm:ss") of a Date, as the database wrapper writes a Date replacement.
 *
 * @param {Date} d - The instant.
 * @returns {string} Its UTC text.
 */
const utcText = (d) => d.toISOString().slice(0, 19).replace("T", " ");

/**
 * One replacement value as SQL text, the way Sequelize formats a replacement.
 *
 * @param {unknown} v - The value.
 * @returns {string} SQL text for it.
 */
const sqlValue = (v) => {
  if (v === null || v === undefined) return "NULL";
  if (Array.isArray(v)) return v.map(sqlValue).join(", ");
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "'0000-00-00 00:00:00'" : `'${utcText(v)}'`;
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (typeof v === "boolean") return v ? "1" : "0";
  return `'${String(v).replace(/'/g, "''")}'`;
};

/**
 * A stored value as mysql2 would answer it: date-like columns as Date objects, others unchanged.
 *
 * @param {string} key - The column name or alias.
 * @param {unknown} v - The SQLite value.
 * @returns {unknown} The value as the code under test receives it from MySQL.
 */
const asMysql = (key, v) => {
  if (!DATE_KEYS.has(key) || typeof v !== "string") return v;
  if (v.startsWith("0000-00-00")) return new Date(Number.NaN);
  const m = /^(\d{4}-\d{2}-\d{2})(?: (\d{2}:\d{2}:\d{2}))?$/.exec(v);
  return m ? new Date(`${m[1]}T${m[2] || "00:00:00"}Z`) : v;
};

/**
 * Puts the MySQL-only words into SQLite's form and the replacements into the text.
 *
 * @param {string} sql - The query as the code under test wrote it.
 * @param {object} replacements - Its named replacements.
 * @returns {string} The query SQLite runs.
 */
const translate = (sql, replacements = {}) =>
  String(sql)
    .replace(/([\w.]+) \+ INTERVAL CAST\((.+?) AS SIGNED\) MINUTE/g, "datetime($1, CAST($2 AS INTEGER) || ' minutes')")
    .replace(/UTC_TIMESTAMP\(\)/g, () => `'${utcText(new Date())}'`)
    .replace(/\s+FOR UPDATE/g, "")
    .replace(/(?<![:\w]):([A-Za-z_]\w*)/g, (whole, name) => (Object.prototype.hasOwnProperty.call(replacements, name) ? sqlValue(replacements[name]) : whole));

/**
 * Installs the engine in place of sequelize.query and sequelize.transaction for one test.
 *
 * @param {import("node:test").TestContext} t - The test, whose mocks are undone when it ends.
 * @param {object} seed - Rows per table, e.g. { dtm_transaction: [...] }.
 * @param {Array<[string, object[]]>} [canned] - A piece of SQL and the rows a query containing it gets, checked first.
 * @returns {{ db: DatabaseSync, rows: (sql: string) => object[], asked: string[] }} The database, a reader for assertions, and every query asked.
 */
const installLedger = (t, seed = {}, canned = []) => {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  /* MySQL's MONTH() / YEAR() of a stored value, read as its text (a zero date gives 0, as MySQL's does). */
  const part = (from, to) => (v) => (v === null || v === undefined ? null : Number(String(v).slice(from, to)));
  db.function("MONTH", { deterministic: true }, part(5, 7));
  db.function("YEAR", { deterministic: true }, part(0, 4));
  for (const [table, rows] of Object.entries(seed)) {
    for (const row of rows) {
      const keys = Object.keys(row);
      db.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...keys.map((k) => row[k]));
    }
  }
  const asked = [];
  t.mock.method(sequelize, "query", async (sql, options = {}) => {
    const text = String(sql);
    asked.push(text);
    if (/GET_LOCK\(/.test(text)) return [[{ got: 1 }], []];
    if (/RELEASE_LOCK\(/.test(text)) return [[{ released: 1 }], []];
    for (const [needle, rows] of canned) if (text.includes(needle)) return [rows, []];
    const runnable = translate(text, options.replacements);
    const verb = runnable.replace(/^\s*(\/\*[\s\S]*?\*\/\s*)*/, "").slice(0, 6).toUpperCase();
    const statement = db.prepare(runnable);
    if (verb === "SELECT") {
      const rows = statement.all().map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, asMysql(k, v)])));
      return [rows, []];
    }
    const result = statement.run();
    if (verb === "INSERT") return [Number(result.lastInsertRowid), Number(result.changes)];
    return [{ affectedRows: Number(result.changes) }, { affectedRows: Number(result.changes) }];
  });
  let depth = 0;
  t.mock.method(sequelize, "transaction", async (work) => {
    if (typeof work !== "function") return { commit: async () => {}, rollback: async () => {} };
    depth += 1;
    const name = `sp${depth}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const result = await work({ fake: "sqlite" });
      db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
      throw error;
    } finally {
      depth -= 1;
    }
  });
  return { db, rows: (sql) => db.prepare(sql).all().map((r) => ({ ...r })), asked };
};

module.exports = { installLedger, translate };
