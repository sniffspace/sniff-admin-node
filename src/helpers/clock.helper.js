// The site clock. Columns the old site and Laravel write with PHP's date()
// (dtm_log.created_date, dtm_user_auth.login_time, otp_verify.expired_at) hold
// Sydney wall-clock time, so a row written by this service must hold the same
// kind of value or the two would disagree by 10-11 hours. Columns the new
// stack writes through Sequelize in UTC (dtm_login_logs.createdAt) stay UTC.
const SITE_ZONE = "Australia/Sydney";

const pad = (n) => String(n).padStart(2, "0");

/** "YYYY-MM-DD HH:mm:ss" for an instant, in a zone (DST handled by the platform's tz data). */
const wallClock = (date = new Date(), zone = SITE_ZONE) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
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

module.exports = { SITE_ZONE, wallClock, siteNow, utcNow, dayStartUtc };
