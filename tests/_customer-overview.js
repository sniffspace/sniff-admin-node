const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const request = require("supertest");
const app = require("../src/bootstrap/app");
const { sequelize } = require("../src/bootstrap/database");
const { forgetRolls } = require("../src/helpers/customer-rule.helper");
const log = require("../src/helpers/log.helper");
const session = require("../src/modules/auth/auth.session");
const access = require("../src/services/identity-access.service");
const { identity } = require("../src/services/identity.service");

const FULL = ["customers.view", "customers.export", "bookings.view", "dogs.view", "spaces.view", "finance.view"];

/**
 * Exercises the real route and SQL against isolated records, including duplicate public visit codes.
 *
 * @param {object} t - The Node test context.
 * @param {string[]} permissions - Permissions held by the test admin.
 * @returns {object} The request helper, test database and SQL history.
 */
function fixture(t, permissions = FULL) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  const db = new DatabaseSync(":memory:");
  const reads = [];
  db.exec(`
    CREATE TABLE dtm_rolls (id INTEGER PRIMARY KEY, access_level TEXT);
    INSERT INTO dtm_rolls VALUES (1, 'all'), (6, 'front');
    CREATE TABLE dtm_user (
      id INTEGER PRIMARY KEY, accountid INTEGER, roll_id INTEGER, firstname TEXT, lastname TEXT DEFAULT 'S***',
      email TEXT DEFAULT 'a***@m***.test', mobile TEXT DEFAULT '04******33', state TEXT, account_type TEXT,
      user_type TEXT, sso TEXT, active TEXT, is_deleted TEXT, deletion_permanent_at TEXT, mobileverification TEXT,
      emailverification TEXT DEFAULT '1', idverification TEXT DEFAULT '1', isgreenidverified TEXT DEFAULT '1',
      is_2fa_enable TEXT, profile_completed INTEGER, newsletter_subscribe INTEGER, created_date TEXT, last_login_time TEXT,
      deletion_requested_at TEXT, deletion_purged_at TEXT, suburb TEXT, postcode TEXT, business_name TEXT, abn TEXT,
      updated_date TEXT, profile_completed_at TEXT, usertimezone TEXT DEFAULT '660'
    );
    INSERT INTO dtm_user (id, roll_id, firstname, account_type, sso, active, is_deleted, mobileverification, created_date) VALUES
      (1, 1, 'Admin', 'space', '0', '1', '0', '1', '2025-07-01'),
      (2, 6, 'Blake', 'both', '3', '1', '0', '1', '2026-12-01 10:59:00'),
      (3, 6, 'Dale', 'dog', '1', '1', '0', NULL, '2026-11-30 23:59:00'),
      (4, 0, 'Fran', 'space', '2', '0', '0', '1', '2025-01-01'),
      (5, NULL, 'Alex', 'dog', NULL, '0', '1', '0', '0000-00-00'),
      (6, 6, 'Lee', 'space', '0', '1', NULL, '1', '2025-05-01');
    CREATE TABLE dtm_spaces (
      id INTEGER PRIMARY KEY, userid INTEGER, space_id INTEGER, name TEXT, state TEXT, latitude REAL,
      longitude REAL, isactive INTEGER, isdraft INTEGER, is_deleted TEXT, monday TEXT DEFAULT '1',
      tuesday TEXT, wednesday TEXT, thursday TEXT, friday TEXT, saturday TEXT, sunday TEXT
    );
    INSERT INTO dtm_spaces (id, userid, space_id, name, state, isactive, isdraft, is_deleted) VALUES
      (11, 2, 1101, 'East', 'NSW', 1, 0, NULL), (12, 2, 1201, 'West', 'WA', 1, 0, NULL),
      (13, 2, 1301, 'Draft', 'QLD', 1, 1, NULL), (14, 4, 1401, 'Removed', 'WA', 1, 0, '2025-01-01'),
      (15, 6, 1501, 'South', 'SA', 0, 0, NULL);
    CREATE TABLE dtm_calender (space_id INTEGER);
    INSERT INTO dtm_calender VALUES (11), (11), (13), (14), (NULL);
    CREATE TABLE dtm_dogs (id INTEGER PRIMARY KEY, dogid INTEGER, userid INTEGER, name TEXT, draft INTEGER, isactive INTEGER);
    INSERT INTO dtm_dogs VALUES (52, 125, 2, 'Rover', 0, 1), (51, 123, 2, 'Spot', 0, 1), (53, 126, 2, 'Draft', 1, 0);
    CREATE TABLE dtm_dog_transaction (id INTEGER PRIMARY KEY, userid INTEGER, balance DECIMAL);
    INSERT INTO dtm_dog_transaction VALUES (1, 2, 999), (2, 2, 10.01), (3, 3, 0.29), (4, 4, 100), (5, 1, 150);
    CREATE TABLE dtm_transaction (id INTEGER PRIMARY KEY, userid INTEGER, balance DECIMAL);
    INSERT INTO dtm_transaction VALUES (1, 2, 230), (2, 2, 20.05), (3, 6, -1.05), (4, 3, 100);
    CREATE TABLE dtm_booking (
      id INTEGER PRIMARY KEY, booking_id TEXT, user_id INTEGER, space_owner_id INTEGER, space_id INTEGER,
      booking_status TEXT, is_deleted INTEGER, booking_date TEXT, checkin_time TEXT, checkout_time TEXT,
      booking_time_zone TEXT DEFAULT '600', space_name TEXT, user_name TEXT DEFAULT 'Secret guest'
    );
    INSERT INTO dtm_booking (id, booking_id, user_id, space_owner_id, space_id, booking_status, is_deleted,
      booking_date, checkin_time, checkout_time, space_name) VALUES
      (90, 'DONE', 3, 2, 11, '4', 0, '2026-09-01', '1:00 pm', '2:00 pm', 'East'),
      (91, 'PAST', 3, 2, 11, '1', 0, '2026-12-01', '10:59 am', '11:59 am', 'East'),
      (92, '50093B', 3, 2, 11, '1', 0, '2026-12-01', '12:00 pm', '1:00 pm', 'East'),
      (93, '50093B', 5, 2, 11, '1', 0, '2026-12-01', '12:00 pm', '1:00 pm', 'East'),
      (94, 'WEST', 3, 2, 12, '1', 0, '2026-12-01', '9:30 am', '10:30 am', 'West'),
      (95, 'CANCELLED', 3, 2, 11, '3', 0, '2026-12-02', '9:30 am', '10:30 am', 'East'),
      (96, 'REMOVED', 3, 2, 11, '1', 1, '2026-12-03', '9:30 am', '10:30 am', 'East'),
      (97, 'SOUTH', 2, 6, 15, '1', 0, '2026-12-02', '10:00 am', '11:00 am', 'South'),
      (98, 'PENDING', 3, 2, 11, '0', 0, '2026-12-03', '9:30 am', '10:30 am', 'East');
  `);
  forgetRolls();
  identity.forgetSearches();
  access._reset();
  t.after(() => {
    db.close();
    access._reset();
    identity.forgetSearches();
    forgetRolls();
  });
  t.mock.method(session, "resolveSession", async () => ({
    ok: true, admin: { id: 1, permissions }, user: { id: 1 }, authId: 10,
  }));
  t.mock.method(log, "writeActivity", async () => {});
  t.mock.method(identity, "forList", async () => ({
    ok: true, byId: new Map([[2, { lastname: "Smith", email: "smith@example.test", mobile: "0411111111" }]]), pending: new Set(),
  }));
  t.mock.method(sequelize, "query", async (sql, { replacements = {} } = {}) => {
    assert.match(sql, /^\s*(?:\/\*M!100101 SET STATEMENT [^*]+\*\/ )?SELECT\b/i);
    reads.push(sql);
    const params = [];
    const statement = sql.replaceAll("COLLATE utf8mb4_unicode_ci", "COLLATE NOCASE").replace(/:(\w+)/g, (_, key) => {
      assert.ok(Object.hasOwn(replacements, key), key);
      const values = [replacements[key]].flat();
      params.push(...values);
      return values.map(() => "?").join(", ");
    });
    return [db.prepare(statement).all(...params)];
  });
  return { db, reads, get: path => request(app).get("/api/customers" + path).set("Authorization", "Bearer unit") };
}

module.exports = { fixture };
