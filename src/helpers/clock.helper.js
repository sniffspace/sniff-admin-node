// The site clock. Columns the old site and Laravel write with PHP's date()
// (dtm_log.created_date, dtm_user_auth.login_time, otp_verify.expired_at) hold
// Sydney wall-clock time, so a row written by this service must hold the same
// kind of value or the two would disagree by 10-11 hours. Columns the new
// stack writes through Sequelize in UTC (dtm_login_logs.createdAt) stay UTC.
//
// TIMESTAMP columns are different (BUG-3326): MySQL stores the instant itself, and the old
// site's connection runs on Sydney time, so the ledgers' booking_date / paid_date hold real
// instants - a visit day the old site saved is Sydney midnight, which this service's "+00:00"
// connection reads as 13:00 or 14:00 UTC the day before. Read such a value with siteWallOf /
// siteDayOf, compare it with a Sydney month through monthStartUtc, and write it as utcNow().
const SITE_ZONE = "Australia/Sydney";

const pad = (n) => String(n).padStart(2, "0");

/* One formatter per zone: making one costs far more than using it, and list exports format every row. */
const formatters = new Map();
const formatterFor = (zone) => {
  if (!formatters.has(zone)) {
    formatters.set(zone, new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }));
  }
  return formatters.get(zone);
};

/** "YYYY-MM-DD HH:mm:ss" for an instant, in a zone (DST handled by the platform's tz data). */
const wallClock = (date = new Date(), zone = SITE_ZONE) => {
  const parts = formatterFor(zone).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get("year")}-${get("month")}-${get("day")} ${pad(Number(get("hour")) % 24)}:${get("minute")}:${get("second")}`;
};

const siteNow = (date = new Date()) => wallClock(date, SITE_ZONE);

/** "YYYY-MM-DD HH:mm:ss" in UTC. */
const utcNow = (date = new Date()) => date.toISOString().slice(0, 19).replace("T", " ");

/**
 * The UTC instant ("YYYY-MM-DD HH:mm:ss") at which a calendar day starts in a zone -
 * so a Sydney day range can be compared with a column stamped in UTC.
 * Settled in two passes, so a day that starts inside a daylight-saving change is still right.
 */
const dayStartUtc = (dayKey, zone = SITE_ZONE) => {
  const [y, m, d] = dayKey.split("-").map(Number);
  const target = Date.UTC(y, m - 1, d);
  let at = target;
  for (let i = 0; i < 2; i += 1) {
    const wall = wallClock(new Date(at), zone);
    const seen = Date.UTC(Number(wall.slice(0, 4)), Number(wall.slice(5, 7)) - 1, Number(wall.slice(8, 10)), Number(wall.slice(11, 13)), Number(wall.slice(14, 16)));
    at += target - seen;
  }
  return utcNow(new Date(at));
};

/**
 * The UTC instant ("YYYY-MM-DD HH:mm:ss") at which a calendar month starts in a zone, so a
 * Sydney month can be compared with a TIMESTAMP as this connection reads it (BUG-3326).
 *
 * @param {number} year - The year.
 * @param {number} month - The month, 1-12.
 * @param {string} [zone] - The zone; Sydney unless named.
 * @returns {string} The UTC text of the month's first instant.
 */
const monthStartUtc = (year, month, zone = SITE_ZONE) => dayStartUtc(`${year}-${pad(month)}-01`, zone);

/**
 * A stored TIMESTAMP as the instant it holds: a Date from the driver, or the text this
 * "+00:00" connection reads.
 *
 * @param {Date|string|null|undefined} value - The stored value.
 * @returns {Date|null} The instant; null for nothing, the old site's zero date ("0000-00-00") or anything unreadable.
 */
const storedInstant = (value) => {
  if (value === null || value === undefined || value === "") return null;
  let at = value;
  if (!(value instanceof Date)) {
    const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}:\d{2}))?/.exec(String(value).trim());
    if (!m) return null;
    at = new Date(`${m[1]}T${m[2] || "00:00:00"}Z`);
  }
  return Number.isNaN(at.getTime()) || at.getUTCFullYear() < 1000 ? null : at;
};

/* A ledger export reads the same few instants again and again (one visit day a day, one paid moment a payout),
   so each is put on the Sydney clock once; the cap keeps a very long export from holding them all. */
const siteWalls = new Map();
const SITE_WALLS_MAX = 20000;

/**
 * A stored TIMESTAMP on the Sydney clock: what the old site's Sydney session reads for it.
 *
 * @param {Date|string|null|undefined} value - The stored value.
 * @returns {string|null} "YYYY-MM-DD HH:mm:ss" in Sydney, or null when there is no instant.
 */
const siteWallOf = (value) => {
  const at = storedInstant(value);
  if (!at) return null;
  const key = at.getTime();
  let wall = siteWalls.get(key);
  if (wall === undefined) {
    if (siteWalls.size >= SITE_WALLS_MAX) siteWalls.clear();
    wall = wallClock(at, SITE_ZONE);
    siteWalls.set(key, wall);
  }
  return wall;
};

/**
 * The Sydney calendar day of a stored TIMESTAMP - exact on both daylight-saving Sundays.
 *
 * @param {Date|string|null|undefined} value - The stored value.
 * @returns {string|null} "YYYY-MM-DD", or null when there is no instant.
 */
const siteDayOf = (value) => {
  const wall = siteWallOf(value);
  return wall ? wall.slice(0, 10) : null;
};

module.exports = { SITE_ZONE, wallClock, siteNow, utcNow, dayStartUtc, monthStartUtc, storedInstant, siteWallOf, siteDayOf };
