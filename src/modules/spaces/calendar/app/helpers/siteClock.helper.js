// BUG-1867 — the clock live stamps its rows with.
//
// Live's PHP runs under `date_default_timezone_set('Australia/Sydney')`
// (config_prod.php:5) and stamps almost every timestamp column with
// `date("Y-m-d H:i:s")` — that is SYDNEY WALL-CLOCK, not UTC. Measured on the
// live database: dtm_user.created_date peaks 09:00–21:00 and dips 03:00–05:00
// (22,603 rows); dtm_spaces.createddate and dtm_dogs.createddate follow the
// same shape. The ONE exception is dtm_booking.booking_created_dt, which live
// writes with gmdate() (mod_api.php:1991) and reads back by adding the
// booking's own booking_time_zone minutes — that column really is UTC and
// must stay UTC.
//
// This stack's Sequelize connection is pinned to timezone "+00:00", so a plain
// `new Date()` is written as UTC. Proven before the fix: a space created at
// 22:30 on 10 Sep in Sydney was stored as `2026-09-10 12:30:00`, ten hours
// behind every live row in the same column. Between midnight and 10:00 in
// Sydney the STORED DAY is the previous day, so the host's "Created between"
// filter on Manage Spaces showed such a space under the wrong date.
//
// The fix is deliberately explicit: a Date whose UTC fields carry the Sydney
// wall-clock. Sequelize (timezone "+00:00") then serialises exactly the string
// live's `date()` would have written — for model attributes AND for raw-query
// replacements (`sequelize.escape` uses the same option). No MySQL timezone
// tables are needed, and daylight saving is handled by Intl.
//
// ⚠️ Use `siteLocalNow()` for a column live stamps with date(). Keep
// `new Date()` for booking_created_dt (gmdate), for the temp-booking hold
// (its expiry arithmetic reads its own writes and must stay self-consistent),
// and for tables that exist only in this stack.

const { DEFAULT_TIME_ZONE } = require("../services/spaceTimezone.service");

// One timezone for the whole site — the same one live's PHP is pinned to.
const SITE_TIME_ZONE = DEFAULT_TIME_ZONE || "Australia/Sydney";

const PARTS_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: SITE_TIME_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/**
 * The Sydney wall-clock of `at` as plain numbers.
 */
function siteLocalParts(at = new Date()) {
  const parts = {};
  for (const part of PARTS_FORMAT.formatToParts(at)) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  // Intl can print "24" for midnight on some engines even with h23.
  if (parts.hour === 24) parts.hour = 0;
  return parts;
}

/**
 * A Date whose UTC fields equal the Sydney wall-clock of `at`. Passed to a
 * Sequelize DATE attribute or a raw-query replacement, it is written as exactly
 * the `YYYY-MM-DD HH:MM:SS` live's `date("Y-m-d H:i:s")` would have produced.
 */
function siteLocalNow(at = new Date()) {
  const p = siteLocalParts(at);
  return new Date(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second));
}

/**
 * The same instant as the string live writes — for a raw SQL replacement or a
 * response payload that should read as site-local time.
 */
function siteLocalDateTimeString(at = new Date()) {
  const p = siteLocalParts(at);
  const pad = (n) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
}

/** `YYYY-MM-DD` of `at` in Sydney. */
function siteLocalDateKey(at = new Date()) {
  return siteLocalDateTimeString(at).slice(0, 10);
}

// The column name lands in SQL text, so only a plain, optionally
// table-qualified identifier is accepted.
const SQL_COLUMN_NAME = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;

/**
 * Builds SQL that moves a TIMESTAMP column, as this stack's "+00:00" connection
 * reads it, onto the Sydney calendar, so YEAR() and MONTH() of the result name
 * the same month a Sydney session (the old PHP site) names. BUG-3320.
 *
 * MySQL here has no named-zone tables (CONVERT_TZ to 'Australia/Sydney' gives
 * NULL), so Sydney's daylight-saving rule is written out. Since 2008 it runs
 * from the first Sunday in October to the first Sunday in April: in UTC months
 * 10 to 3 the next Sydney month begins at 13:00 UTC on the last day (+11 h), in
 * UTC months 4 to 9 at 14:00 UTC (+10 h). Both changeovers fall between the 1st
 * and the 7th, never across a month boundary, so the shift is exact to the
 * month (not to the hour on the two changeover days).
 * tests/invoice-site-month-boundary-qc.test.js holds it to Intl at every month
 * boundary from 2009 to 2040, on SQLite always and on MySQL in read-only audit mode.
 *
 * ADDTIME gives NULL for a zero date (0000-00-00, 15 paid ledger rows on live),
 * so COALESCE hands such a value back unchanged: it keeps the year 0 / month 0
 * it always had, and never joins a real month.
 *
 * @param {string} column - A column name from our own code, optionally table-qualified.
 * @returns {string} A SQL datetime expression for YEAR() or MONTH(), or for a
 *   comparison with a 'YYYY-MM-01 00:00:00' month start.
 * @throws {TypeError} When column is not a plain column name.
 */
function siteMonthClockSql(column) {
  if (typeof column !== "string" || !SQL_COLUMN_NAME.test(column)) {
    throw new TypeError("siteMonthClockSql needs a plain column name");
  }
  return `COALESCE(ADDTIME(${column}, CASE WHEN MONTH(${column}) IN (10, 11, 12, 1, 2, 3) THEN '11:00:00' ELSE '10:00:00' END), ${column})`;
}

module.exports = {
  SITE_TIME_ZONE,
  siteLocalParts,
  siteLocalNow,
  siteLocalDateTimeString,
  siteLocalDateKey,
  siteMonthClockSql,
};
