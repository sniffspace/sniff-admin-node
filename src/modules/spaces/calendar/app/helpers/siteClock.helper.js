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

module.exports = {
  SITE_TIME_ZONE,
  siteLocalParts,
  siteLocalNow,
  siteLocalDateTimeString,
  siteLocalDateKey,
};
