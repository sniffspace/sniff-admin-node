const tzLookup = require('tz-lookup');

function parseCoordinate(value, min, max) {
  if (value === null || value === undefined || String(value).trim() === '') {
    return null;
  }

  const parsed = Number(value);

  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : null;
}

// BUG-2987 - one formatter per zone and field, built on first use and reused.
//
// Building an Intl.DateTimeFormat is slow; asking a built one is fast. The
// booking picker asks tens of thousands of time-zone questions for a single
// day's grid, and a new formatter for each one took four fifths of its time:
// 5.7 seconds on average for the picker's calendar (measured over 93 requests),
// during which no other request on the server was answered.
//
// A formatter never changes once built, so every answer is exactly what a
// freshly built one gives. A zone that does not exist still throws on every
// call (a failed build is never stored), and only a NAMED zone is remembered:
// with no zone the formatter follows the process's own clock setting, which a
// test is free to change while running.
const ZONE_FORMATTER_LIMIT = 1000; // a bound on memory only; real zone names number in the hundreds
const zoneFormatters = new Map();

function zoneFormatter(locale, timeZone, purpose, options) {
  if (typeof timeZone !== 'string' || !timeZone) {
    return new Intl.DateTimeFormat(locale, { timeZone, ...options });
  }
  const key = `${locale}|${purpose}|${timeZone}`;
  let formatter = zoneFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { timeZone, ...options });
    if (zoneFormatters.size < ZONE_FORMATTER_LIMIT) zoneFormatters.set(key, formatter);
  }
  return formatter;
}

function getTimeZonePart(timeZone, at, timeZoneName) {
  return zoneFormatter('en-AU', timeZone, `name:${timeZoneName}`, { timeZoneName })
    .formatToParts(at)
    .find((part) => part.type === 'timeZoneName')?.value ?? '';
}

// The wall-clock fields getLocalDateTimeCandidates reads back for a zone.
const LOCAL_CLOCK_FIELDS = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
};

function parseOffsetMinutes(longOffset) {
  if (longOffset === 'GMT' || longOffset === 'UTC') {
    return 0;
  }

  const match = String(longOffset).match(/^(?:GMT|UTC)([+-])(\d{1,2})(?::(\d{2}))?$/);

  if (!match) {
    return null;
  }

  const minutes = Number(match[2]) * 60 + Number(match[3] ?? 0);

  return match[1] === '-' ? -minutes : minutes;
}

function formatOffset(offsetMinutes) {
  const sign = offsetMinutes < 0 ? '-' : '+';
  const absolute = Math.abs(offsetMinutes);
  const hours = Math.floor(absolute / 60);
  const minutes = absolute % 60;

  return minutes
    ? `${sign}${hours}:${String(minutes).padStart(2, '0')}`
    : `${sign}${hours}`;
}

/**
 * Resolve the space's IANA timezone from its exact coordinates, then let the
 * runtime timezone database apply the offset/abbreviation for the given date.
 * This is what makes Melbourne return AEDT in summer and AEST in winter.
 */
function getCoordinateTimezoneDetails({ latitude, longitude, at = new Date() } = {}) {
  const normalizedLatitude = parseCoordinate(latitude, -90, 90);
  const normalizedLongitude = parseCoordinate(longitude, -180, 180);

  if (normalizedLatitude === null || normalizedLongitude === null) {
    return null;
  }

  const instant = at instanceof Date && Number.isFinite(at.getTime()) ? at : new Date();

  try {
    const timeZone = tzLookup(normalizedLatitude, normalizedLongitude);
    const abbreviation = getTimeZonePart(timeZone, instant, 'short');
    const offsetMinutes = parseOffsetMinutes(getTimeZonePart(timeZone, instant, 'longOffset'));

    if (!timeZone || !abbreviation || offsetMinutes === null) {
      return null;
    }

    return {
      timeZone,
      abbreviation,
      offsetMinutes,
      label: `${timeZone} time — currently ${abbreviation} (UTC${formatOffset(offsetMinutes)})`,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// BUG-1182: the space's own timezone, resolved at READ time.
//
// `dtm_spaces.time_zone` USED to hold this as a plain offset stamped whenever a
// space was saved. That column does not exist on live at all (confirmed against
// live's real `dtm_spaces` structure), so it was empty for essentially every
// space that had not been re-saved through the new app — and an empty value
// silently fell through to the VISITOR'S OWN DEVICE clock, so the same space
// showed different availability to different people. The column is now dropped
// and the value is derived instead, from data live already has.
//
// Order, per the owner's instruction (2026-08-24) to behave the same as live:
//   1. the host's own `dtm_user.usertimezone`, but ONLY when it is a real
//      Australian offset. Live writes that column at login from the visitor's
//      BROWSER (`-1 * $_POST['timezone']`, mod_api/model/api.php:268), so it is
//      frequently empty or foreign — the current data holds 44 users on `330`
//      (India) and 74 empty, and not one Australian value.
//   2. otherwise Australia/Sydney — the single timezone live's entire website
//      runs on (`config_prod.php:5`). This is what makes the ~10,000 existing
//      live spaces keep behaving EXACTLY as they do today.
// The offset is computed live rather than stored, so daylight saving is always
// current — a stored number would be an hour wrong for half the year.
// ---------------------------------------------------------------------------

// The timezone live's whole site runs on. Anything we cannot resolve lands here.
const DEFAULT_TIME_ZONE = 'Australia/Sydney';

// Real Australian UTC offsets in minutes: WA 480, NT 570, QLD/AEST 600,
// SA-in-DST 630, AEDT 660. A value outside this set is not an Australian
// clock, so it is not trusted as one.
const AUSTRALIAN_OFFSET_MINUTES = new Set([480, 570, 600, 630, 660]);

function getTimeZoneOffsetMinutes(timeZone, at = new Date()) {
  if (!timeZone) return null;
  const offset = parseOffsetMinutes(getTimeZonePart(timeZone, at, 'longOffset'));
  return offset === null ? null : offset;
}

// BUG-2987 - the answer for a zone and a wall-clock moment never changes while
// the process runs, and the booking picker asks the very same question once
// for every check-out it tries from a start (and again for the notice rule), so
// the most recent answers are remembered. The memory is bounded (emptied when
// full), a zone that does not exist still throws every time (nothing is stored
// for it), and each caller is handed its own copy, so nothing a caller does to
// its answer can reach the next caller.
const LOCAL_MOMENT_MEMORY_LIMIT = 5000;
const localMomentMemory = new Map();

function getLocalDateTimeCandidates(timeZone, localDateTimeMs) {
  if (!timeZone || !Number.isFinite(localDateTimeMs)) return [];
  if (typeof timeZone !== 'string') return computeLocalDateTimeCandidates(timeZone, localDateTimeMs);

  const key = `${timeZone}|${localDateTimeMs}`;
  let known = localMomentMemory.get(key);
  if (!known) {
    known = computeLocalDateTimeCandidates(timeZone, localDateTimeMs);
    if (localMomentMemory.size >= LOCAL_MOMENT_MEMORY_LIMIT) localMomentMemory.clear();
    localMomentMemory.set(key, known);
  }
  return known.map((match) => ({ ...match }));
}

function computeLocalDateTimeCandidates(timeZone, localDateTimeMs) {
  // An IANA zone can have zero instants (a skipped DST clock time) or two
  // instants (the repeated hour). Sample both sides of the local day so every
  // applicable offset is tested without using the server's own timezone.
  const candidateOffsets = new Set();
  for (const hours of [-36, -12, 0, 12, 36]) {
    const offset = getTimeZoneOffsetMinutes(timeZone, new Date(localDateTimeMs + hours * 60 * 60 * 1000));
    if (Number.isFinite(offset)) candidateOffsets.add(offset);
  }

  const wanted = new Date(localDateTimeMs);
  const matches = [];
  for (const offsetMinutes of candidateOffsets) {
    const utcMs = localDateTimeMs - offsetMinutes * 60 * 1000;
    const actual = new Date(utcMs);
    const formatter = zoneFormatter('en-CA', timeZone, 'local-clock', LOCAL_CLOCK_FIELDS);
    const parts = Object.fromEntries(formatter.formatToParts(actual).filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
    if (
      Number(parts.year) === wanted.getUTCFullYear() &&
      Number(parts.month) === wanted.getUTCMonth() + 1 &&
      Number(parts.day) === wanted.getUTCDate() &&
      Number(parts.hour) === wanted.getUTCHours() &&
      Number(parts.minute) === wanted.getUTCMinutes() &&
      Number(parts.second) === wanted.getUTCSeconds()
    ) {
      matches.push({ utcMs, offsetMinutes });
    }
  }

  return matches.sort((left, right) => left.utcMs - right.utcMs);
}

function parseAustralianOffsetMinutes(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;

  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return null;

  const rounded = Math.round(parsed);
  return AUSTRALIAN_OFFSET_MINUTES.has(rounded) ? rounded : null;
}

// QA-B2-01 (production-readiness QC, 2026-08-28) — DST correctness.
//
// `dtm_user.usertimezone` is a FIXED number captured once (600, 660, 480 …).
// It is only right for half the year in every DST-observing state, and it was
// consulted FIRST — so the more data a host had, the worse the answer. On the
// live snapshot 61 of 145 spaces (NSW/VIC/ACT/TAS/SA with a stored offset) were
// an hour out for roughly half the year, silently shifting the advance-booking
// cutoff, the "cannot book a past time" gate and the 90-day window boundary.
//
// The space's own coordinates are now preferred: getCoordinateTimezoneDetails()
// resolves the IANA zone and applies the offset FOR THE GIVEN DATE, so Sydney
// returns AEDT in summer and AEST in winter while Perth never shifts. All 145
// live spaces carry usable latitude/longitude, so this path applies in practice
// rather than in theory.
//
// The old behaviour is preserved as the fallback chain, so a space with no or
// invalid coordinates behaves exactly as before:
//   coordinates (date-aware)  ->  stored usertimezone  ->  DST-aware Sydney default
// BUG-2005 - "what time is it at this space RIGHT NOW": the same order as
// resolveBookingTimeZoneOffsetMinutes (state -> coordinates -> host -> Sydney)
// so a request-time decision (the booking popup's cut-off, the cancellation
// deadline, the server's past-slot guard) can never sit on the host's login
// snapshot while the crons sit on the space's own clock. Every caller must
// pass the space's state; coordinates alone put live space 354 in Darwin.
function resolveSpaceTimeZoneOffsetMinutes(
  { hostUserTimeZone, latitude, longitude, state } = {},
  at = new Date()
) {
  const coordinateOverride = getStateCoordinateTimeZoneOverride({ latitude, longitude, at });
  if (coordinateOverride) return coordinateOverride.offsetMinutes;

  const stateZone = resolveStateTimeZone(state);
  if (stateZone) {
    const stateOffset = getTimeZoneOffsetMinutes(stateZone, at);
    if (Number.isFinite(stateOffset)) return stateOffset;
  }

  const coordinateDetails = getCoordinateTimezoneDetails({ latitude, longitude, at });
  if (coordinateDetails && Number.isFinite(coordinateDetails.offsetMinutes)) {
    return coordinateDetails.offsetMinutes;
  }

  const hostOffset = parseAustralianOffsetMinutes(hostUserTimeZone);
  if (hostOffset !== null) return hostOffset;

  return getTimeZoneOffsetMinutes(DEFAULT_TIME_ZONE, at) ?? 600;
}

// BUG-1654 - ONE rule for "what time is it at this booking's space", used by
// every booking cron (24 h reminder, arrival instructions, completion) and by
// the offset stamped on a booking when it is created or rescheduled.
//
//   1. the space's state        -> IANA zone (same map the completion cron uses;
//                                  live's own rule) - DST-correct at the booking date
//   2. the space's coordinates  -> IANA zone, only when the state is unknown
//                                  (a mis-geocoded space - live space 354 sits at the
//                                  geographic centre of Australia - must not move a
//                                  WA booking into Darwin time)
//   3. the host's stored timezone
//   4. the offset stored on the booking row (live's own snapshot)
//   5. Australia/Sydney
//
// Old bookings need no repair: the zone comes from the SPACE at cron time, so
// the 196 live rows with a broken stored offset ('0', '', '-420') and every
// snapshot taken before a daylight-saving change resolve correctly.
const AUSTRALIAN_STATE_TIMEZONES = {
  nsw: 'Australia/Sydney',
  'new south wales': 'Australia/Sydney',
  'c-nsw': 'Australia/Sydney',
  qld: 'Australia/Brisbane',
  queensland: 'Australia/Brisbane',
  wa: 'Australia/Perth',
  'western australia': 'Australia/Perth',
  vic: 'Australia/Melbourne',
  victoria: 'Australia/Melbourne',
  'c-vic': 'Australia/Melbourne',
  tas: 'Australia/Hobart',
  tasmania: 'Australia/Hobart',
  sa: 'Australia/Adelaide',
  'south australia': 'Australia/Adelaide',
  act: 'Australia/Sydney',
  'australian capital territory': 'Australia/Sydney',
  nt: 'Australia/Darwin',
  'northern territory': 'Australia/Darwin',
};

// NSW has two legislated regional time zones that cannot be inferred from the
// state value alone. Keep the state-first rule for ordinary spaces (some live
// rows have inaccurate coordinates), but accept these two exact coordinate
// results because neither follows Sydney's clock year-round.
const STATE_COORDINATE_TIME_ZONE_OVERRIDES = new Set([
  'Australia/Broken_Hill',
  'Australia/Lord_Howe',
]);

function getStateCoordinateTimeZoneOverride({ latitude, longitude, at } = {}) {
  const details = getCoordinateTimezoneDetails({ latitude, longitude, at });
  return details && STATE_COORDINATE_TIME_ZONE_OVERRIDES.has(details.timeZone) ? details : null;
}

function resolveStateTimeZone(state) {
  const key = String(state || '').trim().toLowerCase();
  return key ? AUSTRALIAN_STATE_TIMEZONES[key] || null : null;
}

// The instant to evaluate daylight saving at: the booking's own day, mid-day
// in Australia (02:00 UTC = 12:00 AEST / 13:00 AEDT / 10:00 AWST). DST switches
// happen at 2-3 am local, so mid-day is always on the right side of it.
function bookingDayInstant(bookingDate) {
  const parsed = bookingDate instanceof Date ? bookingDate : new Date(bookingDate);
  if (Number.isNaN(parsed.getTime())) return new Date();
  return new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate(), 2, 0, 0));
}

// BUG-2005 - for a REQUEST-time decision the booking's stored offset is only
// worth using when it is a real Australian offset: live carries 196 rows with
// '0', '' or '-420', and a "0" would put the booking on UTC. Returns the value
// unchanged when it is Australian, otherwise "" so the resolver falls through
// to Australia/Sydney. (The crons keep the raw stored value as their own last
// fallback - existing fixtures with "0" and no space information rely on it.)
function australianStoredOffset(value) {
  return parseAustralianOffsetMinutes(value) === null ? "" : String(value).trim();
}

function parseStoredBookingOffsetMinutes(value) {
  const normalized = String(value ?? '').trim();
  if (!normalized) return null;
  if (/^[+-]?\d+$/.test(normalized)) return Number(normalized);
  const match = normalized.match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!match) return null;
  return (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
}

function resolveBookingTimeZoneOffsetMinutes(
  { latitude, longitude, state, hostUserTimeZone, storedBookingTimeZone, bookingDate } = {},
  at = null,
) {
  const instant = at instanceof Date && Number.isFinite(at.getTime()) ? at : bookingDayInstant(bookingDate);

  const coordinateOverride = getStateCoordinateTimeZoneOverride({ latitude, longitude, at: instant });
  if (coordinateOverride) {
    return {
      offsetMinutes: coordinateOverride.offsetMinutes,
      source: 'coordinates-special-zone',
      timeZone: coordinateOverride.timeZone,
    };
  }

  const stateZone = resolveStateTimeZone(state);
  if (stateZone) {
    const offset = getTimeZoneOffsetMinutes(stateZone, instant);
    if (Number.isFinite(offset)) return { offsetMinutes: offset, source: 'state', timeZone: stateZone };
  }

  const coordinateDetails = getCoordinateTimezoneDetails({ latitude, longitude, at: instant });
  if (coordinateDetails && Number.isFinite(coordinateDetails.offsetMinutes)) {
    return { offsetMinutes: coordinateDetails.offsetMinutes, source: 'coordinates', timeZone: coordinateDetails.timeZone };
  }

  const hostOffset = parseAustralianOffsetMinutes(hostUserTimeZone);
  if (hostOffset !== null) return { offsetMinutes: hostOffset, source: 'host', timeZone: null };

  const stored = parseStoredBookingOffsetMinutes(storedBookingTimeZone);
  if (stored !== null) return { offsetMinutes: stored, source: 'stored', timeZone: null };

  return { offsetMinutes: getTimeZoneOffsetMinutes(DEFAULT_TIME_ZONE, instant) ?? 600, source: 'default', timeZone: DEFAULT_TIME_ZONE };
}

// BUG-1655 (D-12) - the calendar day 'now' in a given offset (minutes), as the
// YYYY-MM-DD key the calendar and cron queries compare booking_date against.
function localDateKey(offsetMinutes, now = new Date()) {
  const offset = Number.isFinite(Number(offsetMinutes)) ? Number(offsetMinutes) : (getTimeZoneOffsetMinutes(DEFAULT_TIME_ZONE, now) ?? 600);
  return new Date(now.getTime() + offset * 60 * 1000).toISOString().slice(0, 10);
}

// The site's own calendar day (Australia/Sydney) for jobs that are not tied to one space.
function siteDateKey(now = new Date()) {
  return localDateKey(getTimeZoneOffsetMinutes(DEFAULT_TIME_ZONE, now) ?? 600, now);
}

module.exports = {
  getCoordinateTimezoneDetails,
  resolveBookingTimeZoneOffsetMinutes,
  localDateKey,
  siteDateKey,
  resolveStateTimeZone,
  bookingDayInstant,
  AUSTRALIAN_STATE_TIMEZONES,
  STATE_COORDINATE_TIME_ZONE_OVERRIDES,
  resolveSpaceTimeZoneOffsetMinutes,
  australianStoredOffset,
  parseAustralianOffsetMinutes,
  getTimeZoneOffsetMinutes,
  getLocalDateTimeCandidates,
  DEFAULT_TIME_ZONE,
  AUSTRALIAN_OFFSET_MINUTES,
};
