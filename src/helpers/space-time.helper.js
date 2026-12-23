const { SITE_ZONE } = require("./clock.helper");
const { getLocalDateTimeCandidates, resolveBookingTimeZoneOffsetMinutes } = require("../modules/spaces/calendar/app/services/spaceTimezone.service");

const formatters = new Map();
const offsetsByName = new Map([["AWST", 480], ["ACWST", 525], ["ACST", 570], ["AEST", 600], ["ACDT", 630], ["AEDT", 660]]);

/**
 * Normalises the named and numeric offsets stored by earlier booking clients.
 *
 * @param {unknown} value - A historical time zone abbreviation or numeric offset.
 * @returns {number|null} Minutes east of UTC where the value is recognised.
 */
function storedOffset(value) {
  const raw = String(value ?? "").trim().toUpperCase();
  if (offsetsByName.has(raw)) return offsetsByName.get(raw);
  const clock = /^([+-])(\d{2}):?(\d{2})$/.exec(raw);
  if (clock) {
    const minutes = Number(clock[2]) * 60 + Number(clock[3]);
    return minutes <= 840 && Number(clock[3]) < 60 ? (clock[1] === "-" ? -minutes : minutes) : null;
  }
  return /^[+-]?\d+$/.test(raw) && Math.abs(Number(raw)) <= 840 ? Number(raw) : null;
}

/**
 * Formats an instant in the space's region or its recorded numeric offset.
 *
 * @param {Date} instant - The verified event instant.
 * @param {object} context - The associated space and its recorded time zone settings.
 * @returns {string|null} The local time for display, including fallback information.
 */
function display(instant, context) {
  const { timeZone, offsetMinutes, source } = resolveBookingTimeZoneOffsetMinutes({
    ...context, storedBookingTimeZone: storedOffset(context.storedBookingTimeZone ?? context.booking_time_zone),
  }, instant);
  const zone = timeZone || "UTC";
  if (!formatters.has(zone)) {
    formatters.set(zone, new Intl.DateTimeFormat("en-AU", {
      timeZone: zone, day: "2-digit", month: "2-digit", year: "numeric",
      hour: "numeric", minute: "2-digit", hour12: true, timeZoneName: "short",
    }));
  }
  const value = timeZone ? instant : new Date(instant.getTime() + offsetMinutes * 60000);
  const text = formatters.get(zone).format(value).replace(/[\u202f\u00a0]/g, " ");
  if (source === "default") {
    const linked = context.space_id || context.spaceId || context.state || context.latitude != null && context.longitude != null;
    return linked ? text + " (Sydney fallback)" : null;
  }
  if (timeZone) return text;
  const absolute = Math.abs(offsetMinutes);
  const offset = (offsetMinutes < 0 ? "-" : "+") + String(Math.floor(absolute / 60)).padStart(2, "0") + ":" + String(absolute % 60).padStart(2, "0");
  return text.replace(/(?:GMT|UTC)$/, "UTC" + offset);
}

/**
 * Returns a display-ready space clock for a recorded instant.
 *
 * @param {Date|string|null} value - Timestamp returned by the database or provider.
 * @param {object|null} context - The linked space's state, coordinates and fallback offsets.
 * @param {"utc"|"sydney"} source - The storage convention of the timestamp column.
 * @returns {string|null} Local date, time and zone, or null for an unknown instant.
 */
function spaceTime(value, context, source = "utc") {
  if (!context || !value) return null;
  let ms;
  if (value instanceof Date) {
    ms = value.getTime();
  } else {
    const stamp = String(value).trim().replace(" ", "T");
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(stamp) || stamp.startsWith("0000")) return null;
    ms = Date.parse(/[zZ]$|[+-]\d\d:?\d\d$/.test(stamp) ? stamp : stamp + "Z");
  }
  if (!Number.isFinite(ms)) return null;
  if (source === "utc") return display(new Date(ms), context);
  const matches = getLocalDateTimeCandidates(SITE_ZONE, ms);
  return [...new Set(matches.map(({ utcMs }) => display(new Date(utcMs), context)).filter(Boolean))].join(" or ") || null;
}

/**
 * Names a timezone that is only known as minutes from UTC.
 *
 * @param {number} minutes - The offset, negative behind UTC.
 * @returns {string} The label, such as "UTC+09:30".
 */
const offsetLabel = (minutes) => {
  const size = Math.abs(minutes);
  return `UTC${minutes < 0 ? "-" : "+"}${String(Math.floor(size / 60)).padStart(2, "0")}:${String(size % 60).padStart(2, "0")}`;
};

module.exports = { spaceTime, offsetLabel };
