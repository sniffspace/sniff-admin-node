const { Op } = require("sequelize");
const { getBookingEndMinutes, getCalendarClosingMinutes, toAbsoluteBookingWindow, bookingWindowsOverlap } = require("./bookingWindow.helper");
const { siteLocalNow } = require("./siteClock.helper");
// BUG-1281 — live recounts dtm_user.spaces_count on calendar save too (calender.php:443).
const userCounters = require("./userCounters.helper");
const { Calendar, Booking, Space } = require("../models");
const User = require("../models/User");
const { saveSpaceLog, LOG_TYPE } = require("./log.helper");
const { getOpenWeekdays } = require("./spaceCalendarGate.helper");
const { logSpaceActivity } = require("./activityLog.helper");
const { sequelize } = require("../bootstrap/database");
const { resolveBookingTimeZoneOffsetMinutes, localDateKey } = require("../services/spaceTimezone.service");
const {
  getLiveBlockedDateKeys,
  mergeLiveBlocksIntoCalendar,
} = require("../services/spaceUnavailable.service");

// BUG-1655 (D-12) - the space's own calendar day (state -> coordinates -> host ->
// Sydney), so a Perth host's "from today" does not roll over at 10 pm Perth time.
// Falls back to the site day when the space cannot be read (stubbed tests, odd rows).
async function spaceTodayKey(spaceId) {
  let row = null;
  try {
    row = spaceId ? await Space.findByPk(spaceId, { attributes: ["id", "state", "latitude", "longitude"], raw: true }) : null;
  } catch {
    row = null;
  }
  const zone = resolveBookingTimeZoneOffsetMinutes(
    { state: row?.state, latitude: row?.latitude, longitude: row?.longitude },
    new Date(),
  );
  return localDateKey(zone.offsetMinutes);
}
exports.__spaceTodayKeyForTests = spaceTodayKey;
// BUG-1430 - live stamps dtm_spaces.live_date + mails the admin the first
// time an active space has a calendar (spaceUpdateLiveDate); same hook here.
// Property access on purpose so tests can stub the seam.
const spaceLiveDateService = require("../services/spaceLiveDate.service");

const normalizeNullableValue = (value) => {
  if (value === undefined) return undefined;
  if (value === null) return null;

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "" || trimmed.toLowerCase() === "null") {
      return null;
    }
    return trimmed;
  }

  return value;
};

const parseJsonIfNeeded = (value) => {
  if (typeof value !== "string") {
    return value;
  }

  try {
    return JSON.parse(value);
  } catch (error) {
    return value;
  }
};

const normalizeTimeSlots = (value) => {
  if (value === undefined) return undefined;
  if (value === null) return [];

  const values = Array.isArray(value) ? value : [value];

  return values
    .map((item) => String(item).trim())
    .filter((item) => item !== "");
};

const normalizeDayWiseTimes = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  return Object.entries(value).reduce((acc, [day, slots]) => {
    acc[day] = normalizeTimeSlots(slots);
    return acc;
  }, {});
};

const normalizeWorkingHours = (value) => {
  const normalized = normalizeNullableValue(value);

  if (normalized === undefined || normalized === null) {
    return normalized;
  }

  const parsed = parseJsonIfNeeded(normalized);

  if (!parsed || typeof parsed !== "object") {
    return parsed;
  }

  if (Array.isArray(parsed)) {
    return parsed;
  }

  return {
    start_time: normalizeDayWiseTimes(parsed.start_time),
    end_time: normalizeDayWiseTimes(parsed.end_time),
  };
};

const getDateRangeForFilter = (value) => {
  const normalized = String(value || "").trim();
  if (!normalized) {
    return null;
  }

  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) {
    return null;
  }

  const start = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0)
  );
  const end = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1, 0, 0, 0, 0)
  );

  return { start, end };
};

const pickBookingDateFilter = (data = {}) =>
  String(
    data.booking_date || data.date || data.selected_date || data.checkDate || data.check_date || ""
  ).trim();

const buildCalendarBookingList = (bookings = []) =>
  bookings.map((booking) => ({
    id: booking.id,
    booking_id: booking.booking_id,
    booking_date: booking.booking_date,
    booking_status: String(booking.booking_status || ""),
    checkin_time: booking.checkin_time || "",
    checkout_time: booking.checkout_time || "",
  }));

const WEEKDAY_COLUMNS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

// BUG-1443 — the open/closed decision now lives in ONE place
// (`spaceCalendarGate.helper.js`), because the listing gate and the
// "Set Calendar" prompts read the very same rule. This function still owns
// WRITING the flags; it no longer owns deciding them.
const buildSpaceWeekdayFlags = (workingHours) => {
  const parsed = parseJsonIfNeeded(workingHours);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const openDays = new Set(getOpenWeekdays(parsed));

  return WEEKDAY_COLUMNS.reduce((flags, day) => {
    flags[day] = openDays.has(day) ? "1" : "0";
    return flags;
  }, {});
};

// Mirrors live's savecalender exactly (mod_api2.php:1628-1638): one combined
// `space_arr` (first_available_date + the 7 weekday flags) written back onto
// dtm_spaces in the same DB::update call every time the calendar is saved.
// Node previously only synced the weekday flags and skipped
// first_available_date — a real gap, since buildFindSpaceFilters filters
// public date-based space search on dtm_spaces.first_available_date.
const syncSpaceCalendarFields = async (spaceId, { workingHours, firstAvailableDate } = {}, transaction) => {
  const flags = buildSpaceWeekdayFlags(workingHours) || {};

  if (firstAvailableDate !== undefined) {
    flags.first_available_date = firstAvailableDate;
  }

  if (!Object.keys(flags).length) return;

  await Space.update(flags, {
    where: { id: spaceId },
    transaction,
  });
};

// ---------------------------------------------------------------------------
// BUG-794 — the AUTHORITY on "a blocked date must not bury a confirmed booking".
//
// The app runs the same rule before it saves, but its booking list is only as
// fresh as its last fetch — a calendar page left open across booking changes
// checked against bookings that no longer existed (the client-reported false
// "clashes with a confirmed booking"), and the reverse held too: a stale page
// could save a block ON TOP of a brand-new booking and the server accepted it
// without looking. The server now re-checks every save against the CURRENT
// bookings, so neither direction depends on what the browser happened to have.
// Same strict `<`/`>` overlap as the client (touching endpoints are fine).
// ---------------------------------------------------------------------------

const parseTimeLabelToMinutesServer = (value) => {
  const match = String(value ?? "")
    .trim()
    .toUpperCase()
    .match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/);

  if (!match) return null;

  let hours = Number(match[1]);
  const minutes = Number(match[2]);

  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || hours > 12 || minutes > 59) return null;
  if (match[3] === "PM" && hours !== 12) hours += 12;
  if (match[3] === "AM" && hours === 12) hours = 0;

  return hours * 60 + minutes;
};

const toBookingDateKey = (value) => {
  // BUG-3034 - an Invalid Date (an old-site 0000-00-00 row) is no day at all: answer ""
  // like an unreadable string, so callers skip it, instead of throwing from toISOString().
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString().slice(0, 10);

  // CHANGE-2101 - an unpadded month/day ("2024-7-23", live) is the same day.
  const match = String(value ?? "").match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/);

  return match ? `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}` : "";
};

const getEntryDateKeys = (entry) => {
  if (Number(entry?.issingleday) !== 0) {
    const single = toBookingDateKey(entry?.specialdate);
    return single ? [single] : [];
  }

  const start = toBookingDateKey(entry?.start_date || entry?.specialdate);
  const end = toBookingDateKey(entry?.end_date || start);

  if (!start) return [];

  const keys = [];
  const cursor = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end || start}T00:00:00Z`);

  // Hard cap so a hand-built request cannot make the server walk years of days.
  for (let step = 0; cursor <= last && step < 400; step += 1) {
    keys.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  return keys;
};

// 0 = Sunday … 6 = Saturday for a YYYY-MM-DD key (UTC-based so the server's
// own timezone can never shift the weekday).
const dateKeyWeekday = (dateKey) => {
  const match = String(dateKey ?? "").match(/^(\d{4})-(\d{2})-(\d{2})$/);

  if (!match) return null;

  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay();
};

const WEEKDAY_NAMES = [
  "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
];

// BUG-1352 — the OTHER way a host can strand a confirmed booking.
//
// findBookingClashForBlockedEntries (below) guards `special_working_hours`, the
// explicit blocked windows. It does NOT see `working_hours`, the ordinary weekly
// opening hours — so narrowing Monday from 9am-6pm to 9am-11am left a confirmed
// 3pm Monday booking sitting OUTSIDE the space's own stated open hours, with no
// warning to the host. Same class of defect as BUG-794, reached from the other
// direction.
//
// Shape of working_hours, from the real rows:
//   {"start_time": {"Monday": ["09:00 AM"], ...},
//    "end_time":   {"Monday": ["06:00 PM"], ...}}
// Arrays, because a day can carry more than one open window; a booking only has
// to fit inside ONE of them.
//
// ⚠️ Only bookings from TODAY onward are considered. Working hours are a
// permanent weekly rule, so a booking that already happened must never stop a
// host editing next week's hours — unlike the blocked-window guard, where the
// dates are specific and a past date can only match a past booking anyway.
const findBookingOutsideWorkingHours = async (space_id, workingHours, options = {}) => {
  const hours = parseJsonIfNeeded(workingHours);

  // No working hours supplied means this save is not changing them.
  if (!hours || typeof hours !== "object") return null;

  const startByDay = hours.start_time;
  const endByDay = hours.end_time;

  if (!startByDay || !endByDay || typeof startByDay !== "object" || typeof endByDay !== "object") {
    return null;
  }

  // BUG-1655 (D-12) - 'today' is the SPACE's calendar day, not the UTC one.
  const todayKey = await spaceTodayKey(space_id);

  const bookings = await Booking.findAll({
    where: {
      space_id,
      booking_status: "1",
      booking_date: { [Op.gte]: todayKey },
    },
    attributes: ["id", "booking_date", "checkin_time", "checkout_time"],
  });

  if (!bookings.length) return null;

  const asList = (value) => (Array.isArray(value) ? value : value == null ? [] : [value]);

  // BUG-2766 - does this booking sit inside one of the day's windows in the given schedule?
  const fitsDay = (startMap, endMap, dayName, bookingStart, bookingEnd) => {
    const starts = asList(startMap?.[dayName]);
    const ends = asList(endMap?.[dayName]);
    for (let index = 0; index < starts.length; index += 1) {
      const openAt = parseTimeLabelToMinutesServer(starts[index]);
      const closeAt = parseTimeLabelToMinutesServer(ends[index]);
      if (openAt === null || closeAt === null) continue;
      const normalizedClose = getCalendarClosingMinutes(openAt, closeAt);
      if (normalizedClose !== null && bookingStart >= openAt && bookingEnd <= normalizedClose) return true;
    }
    return false;
  };
  const storedHours = options.storedHours && typeof options.storedHours === "object" ? options.storedHours : null;

  for (const booking of bookings) {
    const dateKey = toBookingDateKey(booking.booking_date);
    const weekdayIndex = dateKeyWeekday(dateKey);

    if (weekdayIndex === null) continue;

    const bookingStart = parseTimeLabelToMinutesServer(booking.checkin_time);
    const rawBookingEnd = parseTimeLabelToMinutesServer(booking.checkout_time);

    // An unreadable time cannot be proven to clash, and refusing a host's save
    // over a row we cannot parse would be the worse failure.
    if (bookingStart === null || rawBookingEnd === null) continue;
    const bookingEnd = getBookingEndMinutes(bookingStart, rawBookingEnd);
    if (bookingEnd === null) continue;

    const dayName = WEEKDAY_NAMES[weekdayIndex];
    // BUG-2752 - when the caller names the weekdays whose hours changed, every other day is
    // left alone: an unchanged schedule can never strand a booking it did not strand before.
    if (options.onlyDays && !options.onlyDays.has(dayName)) continue;
    // BUG-2766 (deep QC 2026-10-23, space 511) - a booking that ALREADY sat outside the stored hours
    // (sold by the old app, e.g. 05:00-06:00 pm on a 07:00-05:30 day) is outside before and after any
    // change the host makes; it is not this change's doing and must not block an unrelated change to
    // the day. Only a booking that fits today and would stop fitting is this guard's business.
    if (storedHours && storedHours.start_time && storedHours.end_time
        && !fitsDay(storedHours.start_time, storedHours.end_time, dayName, bookingStart, bookingEnd)) continue;
    const starts = asList(startByDay[dayName]);
    const ends = asList(endByDay[dayName]);

    let fitsSomeWindow = false;

    for (let index = 0; index < starts.length; index += 1) {
      const openAt = parseTimeLabelToMinutesServer(starts[index]);
      const closeAt = parseTimeLabelToMinutesServer(ends[index]);

      if (openAt === null || closeAt === null) continue;

      const normalizedClose = openAt === null || closeAt === null ? null : getCalendarClosingMinutes(openAt, closeAt);
      if (normalizedClose !== null && bookingStart >= openAt && bookingEnd <= normalizedClose) {
        fitsSomeWindow = true;
        break;
      }
    }

    // A weekday with no readable window at all is the space closed that day —
    // which strands the booking just as surely as a too-narrow window.
    if (!fitsSomeWindow) {
      return { booking, dayName, dateKey };
    }
  }

  return null;
};

const findBookingClashForBlockedEntries = async (space_id, specialWorkingHours) => {
  const entries = parseJsonIfNeeded(specialWorkingHours);

  if (!Array.isArray(entries) || !entries.length) return null;

  const bookings = await Booking.findAll({
    where: { space_id, booking_status: "1" },
    attributes: ["id", "booking_date", "checkin_time", "checkout_time"],
  });

  if (!bookings.length) return null;

  for (const entry of entries) {
    const dateKeys = new Set(getEntryDateKeys(entry));

    if (!dateKeys.size) continue;

    // BUG-925 — a repeating entry (allday "2") covers its weekday every week
    // from the anchor onward, so a confirmed booking on ANY future occurrence
    // clashes, not only one on the stored anchor date (the client has checked
    // this since BUG-922; the server — the authority per BUG-794 — did not).
    const repeatAnchor = String(entry?.allday) === "2" ? toBookingDateKey(entry?.specialdate) : "";
    const repeatWeekday = repeatAnchor ? dateKeyWeekday(repeatAnchor) : null;
    const entryCoversBookingDate = (bookingDateKey) => {
      if (dateKeys.has(bookingDateKey)) return true;
      if (!repeatAnchor || repeatWeekday === null) return false;

      return bookingDateKey >= repeatAnchor && dateKeyWeekday(bookingDateKey) === repeatWeekday;
    };

    const blockStart = parseTimeLabelToMinutesServer(entry?.start_time);
    const blockEnd = parseTimeLabelToMinutesServer(entry?.end_time);
    // No usable times, or "mark as closed": the whole day is being taken, so
    // any confirmed booking on it clashes regardless of when it runs.
    const normalizedBlockEnd = blockStart === null || blockEnd === null ? null : getBookingEndMinutes(blockStart, blockEnd);
    const closesWholeDay = Number(entry?.mark_as_close) === 1 || normalizedBlockEnd === null;

    for (const booking of bookings) {
      const bookingDateKey = toBookingDateKey(booking.booking_date);
      const bookingStart = parseTimeLabelToMinutesServer(booking.checkin_time);
      const bookingEnd = parseTimeLabelToMinutesServer(booking.checkout_time);
      const bookingWindow = toAbsoluteBookingWindow(bookingDateKey, bookingStart, bookingEnd);
      const bookingDay = new Date(`${bookingDateKey}T00:00:00Z`);
      if (Number.isNaN(bookingDay.getTime())) continue;
      for (const offset of [-1, 0, 1]) {
        const blockDate = new Date(bookingDay);
        blockDate.setUTCDate(blockDate.getUTCDate() + offset);
        const blockDateKey = blockDate.toISOString().slice(0, 10);
        if (!entryCoversBookingDate(blockDateKey)) continue;
        if (!bookingWindow) return booking;
        const blockWindow = closesWholeDay
          ? { start: blockDate.getTime() / 60000, end: blockDate.getTime() / 60000 + 1440 }
          : toAbsoluteBookingWindow(blockDateKey, blockStart, blockEnd);
        if (bookingWindowsOverlap(bookingWindow, blockWindow)) return booking;
      }
    }
  }

  return null;
};

// Exported for the parity tests: this is the only thing standing between a
// narrowed weekly schedule and a confirmed booking left outside it, and it is
// easy to lose in a refactor — the same reason isInvitationBookingVisible is
// exported in booking.helper.js.
exports.__findBookingOutsideWorkingHours = findBookingOutsideWorkingHours;

// BUG-2751 (owner 2026-10-23, space 372) - the clash check above used to run over EVERY entry
// of the saved list, not only the one the host was adding. Blocks saved through the OLD app
// (which has no clash check) already sat on confirmed bookings, so every later save from this
// app was refused - a host adding a 3-4 pm block was told it clashed with an 11:00 booking that
// only an old 10:00-11:30 block touched - and the message named the booking, never the block.
// Now only entries that are NEW or CHANGED against the stored row are checked (the app has
// always checked the candidate alone), and a refusal names the block as well as the booking.
// BUG-2770 - the same time arrives in more than one spelling: the old site and the admin store
// "07:00 AM", the app sends "7:00 AM" back for it (194 of the 212 live rows are in the old spelling).
// Compared as text, EVERY weekday counted as "changed" on EVERY save from the app, so the opening-hours
// guard ran for all seven days and refused space 511's Friday block over a Thursday booking the host was
// not touching. One canonical form: upper-case, single spaces, no leading zero on the hour, a space
// before AM/PM. "12:00 PM" stays "12:00 PM" - only a leading zero is dropped, never a digit.
const normaliseTimeLabel = (value) =>
  String(value ?? "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, " ")
    .replace(/^0(?=\d)/, "")
    .replace(/(\d)(AM|PM)$/, "$1 $2");

// What makes two blocked entries "the same block": the dates it covers, whether it repeats,
// whether it closes the day, and its times. `order` and `updatetime` are bookkeeping, not identity.
const blockedEntryIdentity = (entry) =>
  JSON.stringify([
    getEntryDateKeys(entry).join(","),
    String(entry?.allday ?? "").trim(),
    Number(entry?.mark_as_close) === 1 ? 1 : 0,
    normaliseTimeLabel(entry?.start_time),
    normaliseTimeLabel(entry?.end_time),
  ]);

// The space's stored calendar row (null when there is none yet). A read failure is thrown to the
// caller, which then checks everything (the old, stricter rules) - never a silent pass.
// BUG-2753 - by space_id alone: live keeps ONE row per space and some of its rows carry a NULL
// user_id (4 on the 2026-10-23 dump), so a space_id + user_id lookup missed the host's own row.
// The caller has already proven on dtm_spaces that this user owns the space.
const loadStoredCalendarRow = async (space_id) =>
  Calendar.findOne({ where: { space_id }, order: [["id", "DESC"]] });

const storedBlockedEntriesOf = (row) => {
  const entries = parseJsonIfNeeded(row?.special_working_hours);
  return Array.isArray(entries) ? entries : [];
};

// null when the row holds no readable weekly hours (then every day is checked).
const storedWorkingHoursOf = (row) => {
  const hours = parseJsonIfNeeded(row?.working_hours);
  if (!hours || typeof hours !== "object" || Array.isArray(hours)) return null;
  if (!hours.start_time || typeof hours.start_time !== "object" || !hours.end_time || typeof hours.end_time !== "object") return null;
  return hours;
};

// BUG-2752 (fresh live dumps 2026-10-23, space 511) - the weekly-hours guard used to look at EVERY
// weekday on EVERY save, so a confirmed booking that an old-app sale had left outside the hours
// ("05:00-06:00 pm" on a 07:00-05:30 day) refused every later save, hours changed or not.
// The weekdays whose windows differ between the stored row and the request - added, removed, or
// any window moved - are the only ones the guard needs to look at.
const normaliseWindowList = (value) =>
  (Array.isArray(value) ? value : value == null ? [] : [value]).map((label) => normaliseTimeLabel(label));

const changedWorkingHourDays = (storedHours, incomingHours) => {
  const incoming = parseJsonIfNeeded(incomingHours);
  const changed = new Set();
  if (!incoming || typeof incoming !== "object") return changed;
  const incomingStart = incoming.start_time || {};
  const incomingEnd = incoming.end_time || {};
  for (const day of WEEKDAY_NAMES) {
    const before = JSON.stringify([normaliseWindowList(storedHours.start_time[day]), normaliseWindowList(storedHours.end_time[day])]);
    const after = JSON.stringify([normaliseWindowList(incomingStart[day]), normaliseWindowList(incomingEnd[day])]);
    if (before !== after) changed.add(day);
  }
  return changed;
};

const formatDateKeyLabel = (dateKey) =>
  dateKey ? `${dateKey.slice(8, 10)}/${dateKey.slice(5, 7)}/${dateKey.slice(0, 4)}` : "";

// How the refusal names the block the host just added or changed.
const describeBlockedEntry = (entry) => {
  const dateKeys = getEntryDateKeys(entry);
  const first = formatDateKeyLabel(dateKeys[0] || toBookingDateKey(entry?.specialdate));
  const last = formatDateKeyLabel(dateKeys[dateKeys.length - 1] || "");
  const times = [entry?.start_time, entry?.end_time]
    .map((value) => String(value ?? "").trim())
    .filter(Boolean)
    .join(" - ");

  if (Number(entry?.mark_as_close) === 1) return `closing ${first} would cover it`;

  if (String(entry?.allday) === "2") {
    const weekday = dateKeys[0] ? WEEKDAY_NAMES[dateKeyWeekday(dateKeys[0])] : "";
    return `your repeating block (every ${weekday} from ${first}${times ? `, ${times}` : ", all day"}) overlaps it`;
  }

  const timesPart = times ? ` (${times})` : " (all day)";
  if (dateKeys.length > 1 && last && last !== first) return `your block from ${first} to ${last}${timesPart} overlaps it`;
  return `your block on ${first}${timesPart} overlaps it`;
};

exports.createCalendarHelper = async (data = {}) => {
  const space_id = data.space_id;
  const user_id = data.user_id;

  if (!space_id) {
    return {
      status: "0",
      code: 400,
      message: "Something went wrong. Please try again.",
    };
  }

  if (!user_id) {
    return {
      status: "0",
      code: 400,
      message: "Please sign in to continue.",
    };
  }

  // Ownership guard: only the space owner may save its calendar. Without this,
  // syncSpaceCalendarFields below would let anyone rewrite a foreign space's
  // weekday flags / first_available_date (IDOR).
  const ownedSpace = await Space.findOne({
    where: { id: space_id, userid: user_id },
    attributes: ["id", "name"],
  });

  if (!ownedSpace) {
    return {
      status: "0",
      code: 404,
      type: "space",
      message: "Space not found or you do not have permission to manage its calendar",
    };
  }

  // BUG-794 — reject a save whose blocked dates sit on a confirmed booking,
  // against the CURRENT bookings (the client's own copy of this rule can be
  // stale). Same message the app shows, so the host sees one wording.
  // BUG-1429 - live's dtm_space_unavailable rows (the old site's own blocked
  // dates; 280 future rows across 9 active spaces on the live data) are served
  // to this host read-only. The editor now lets the host REMOVE one: the app
  // sends its date here and the row is deleted exactly the way live's own
  // saveUnavilable(isunavilable=0) deletes it - by space_id + start_date
  // (every live row is single-day: start_date = end_date on all 280).
  // Ownership is already proven above (the space belongs to user_id).
  const removeLiveBlockDates = Array.isArray(data.remove_live_block_dates)
    ? [...new Set(data.remove_live_block_dates.map((value) => String(value || "").trim()).filter((value) => /^\d{4}-\d{2}-\d{2}$/.test(value)))]
    : [];
  for (const blockDate of removeLiveBlockDates) {
    try {
      await sequelize.query(
        "DELETE FROM dtm_space_unavailable WHERE space_id = :spaceId AND start_date = :blockDate AND start_date = end_date",
        { replacements: { spaceId: space_id, blockDate } }
      );
    } catch (removeError) {
      return {
        status: "0",
        code: 400,
        message: "Unable to update blocked dates. Please try again.",
        type: "update_calendar",
      };
    }
  }

  // BUG-2751 - only NEW or CHANGED entries are checked (see blockedEntryIdentity above).
  // If the stored row cannot be read, every entry is checked - the old, stricter rule.
  const incomingEntries = parseJsonIfNeeded(data.special_working_hours);
  const incomingList = Array.isArray(incomingEntries) ? incomingEntries : [];
  // The stored row is read once; it feeds this check and the weekly-hours guard below (BUG-2752).
  let storedRow = null;
  let storedRowReadable = true;
  try {
    storedRow = await loadStoredCalendarRow(space_id);
  } catch {
    storedRowReadable = false;
  }
  const storedIdentities = storedRowReadable ? new Set(storedBlockedEntriesOf(storedRow).map(blockedEntryIdentity)) : null;
  const entriesToCheck = storedIdentities
    ? incomingList.filter((entry) => !storedIdentities.has(blockedEntryIdentity(entry)))
    : incomingList;

  let clashingBooking = null;
  let clashingEntry = null;
  for (const entry of entriesToCheck) {
    const booking = await findBookingClashForBlockedEntries(space_id, [entry]);
    if (booking) {
      clashingBooking = booking;
      clashingEntry = entry;
      break;
    }
  }

  if (clashingBooking) {
    const windowLabel = [clashingBooking.checkin_time, clashingBooking.checkout_time]
      .map((value) => String(value ?? "").trim())
      .filter(Boolean)
      .join(" - ");
    // Saying WHICH day the booking is on matters once repeating rules and date
    // ranges are involved — the clash may sit weeks away from the date the
    // host typed, and a bare time window reads as nonsense there (BUG-924).
    const dateKey = toBookingDateKey(clashingBooking.booking_date);
    const dateLabel = formatDateKeyLabel(dateKey);
    const blockDescription = describeBlockedEntry(clashingEntry);

    return {
      status: "0",
      code: 400,
      type: "calendar_booking_clash",
      message: windowLabel
        ? `This clashes with a confirmed booking${dateLabel ? ` on ${dateLabel}` : ""} (${windowLabel}) — ${blockDescription}. Choose a time outside it, or block a different date.`
        : `This clashes with a confirmed booking — ${blockDescription}, so it cannot be blocked or closed.`,
    };
  }

  // BUG-1352 — the same protection for the ordinary weekly opening hours.
  // Checked separately, and with its own wording, because the host is doing a
  // different thing here: not blocking a date, but closing the space earlier
  // (or entirely) on a weekday that already has a booking inside it.
  // BUG-2752 - only the weekdays whose hours changed are checked; with no stored hours to compare
  // against (no row, unreadable row) every day is checked as before.
  const storedHours = storedRowReadable ? storedWorkingHoursOf(storedRow) : null;
  const onlyDays = storedHours ? changedWorkingHourDays(storedHours, data.working_hours) : undefined;
  const outsideHours = onlyDays && onlyDays.size === 0
    ? null
    : await findBookingOutsideWorkingHours(space_id, data.working_hours, onlyDays ? { onlyDays, storedHours } : {});

  if (outsideHours) {
    const { booking, dayName, dateKey } = outsideHours;
    const windowLabel = [booking.checkin_time, booking.checkout_time]
      .map((value) => String(value ?? "").trim())
      .filter(Boolean)
      .join(" - ");
    const dateLabel = dateKey
      ? `${dateKey.slice(8, 10)}/${dateKey.slice(5, 7)}/${dateKey.slice(0, 4)}`
      : "";

    return {
      status: "0",
      code: 400,
      type: "calendar_booking_clash",
      message: windowLabel
        ? `These ${dayName} hours would leave a confirmed booking${dateLabel ? ` on ${dateLabel}` : ""} (${windowLabel}) outside your opening hours. Widen the hours, or cancel that booking first.`
        : `These ${dayName} hours would leave a confirmed booking outside your opening hours.`,
    };
  }

  const payload = {
    space_id,
    user_id,
    first_available_date: normalizeNullableValue(data.first_available_date),
    working_hours: normalizeWorkingHours(data.working_hours),
    special_date: normalizeNullableValue(data.special_date),
    special_working_hours: normalizeWorkingHours(data.special_working_hours),
    // BUG-1893 - the site clock, like every other live-parity stamp; live's own
    // 206 calendar rows sit on Sydney's clock (their hours peak 10:00-21:00).
    created_date: normalizeNullableValue(data.created_date) || siteLocalNow(),
  };

  // BUG-2753 - the space's one row, by space_id (ownership is proven above). The old site updates
  // `where space_id=%d` the same way; a space_id + user_id lookup missed live's NULL-user_id rows
  // and INSERTED a second row for the space on every save.
  const existingCalendar = await Calendar.findOne({
    where: { space_id },
    order: [["id", "DESC"]],
  });

  if (existingCalendar) {
    // BUG-1157: `clone: true` is REQUIRED — see the identical note in
    // dog.helper.js. Without it the before/after snapshots are the same live
    // object, so every calendar update wrote no activity log.
    const toPlainForLog = (instance) =>
      typeof instance.get === "function" ? instance.get({ plain: true, clone: true }) : { ...instance };
    let oldPlainForLog;
    let newPlainForLog;
    await sequelize.transaction(async (transaction) => {
      oldPlainForLog = toPlainForLog(existingCalendar);
      await existingCalendar.update({
        // BUG-2753 - the row gains (or keeps) its owner; an ownerless live row is repaired here.
        user_id,
        first_available_date: payload.first_available_date,
        working_hours: payload.working_hours,
        special_date: payload.special_date,
        special_working_hours: payload.special_working_hours,
      }, { transaction });
      if (typeof existingCalendar.reload === "function") await existingCalendar.reload({ transaction });
      newPlainForLog = toPlainForLog(existingCalendar);
      await syncSpaceCalendarFields(space_id, {
        workingHours: payload.working_hours,
        firstAvailableDate: payload.first_available_date,
      }, transaction);
      await logSpaceActivity({
        spaceId: space_id,
        userId: user_id,
        action: "calendar_update",
        summary: `Updated calendar for "${ownedSpace.name || "Space"}"`,
        before: oldPlainForLog,
        after: newPlainForLog,
        transaction,
      });
    });

    // dtm_log SPACE_CALENDER_UPDATE — mirrors live's mod_api2.php (~line 1694).
    const [calendarSpace, hostUser] = await Promise.all([
      Space.findByPk(space_id, { attributes: ["name"] }),
      User.findByPk(user_id, { attributes: ["first_name", "last_name"] }),
    ]);
    const hostname = hostUser ? `${hostUser.first_name || ""} ${hostUser.last_name || ""}`.trim() : "";
    // BUG-2050 - a listing whose name could not be read used to log
    // "Host updated calender for " with nothing after it, and an empty
    // space_name column - the row then named neither the host nor the listing.
    // (The wording stays live's own for the app path - mod_api2.php:1696 writes
    // the literal "Host"; the person's name is in user_name/user on the row.)
    const spacename = String(calendarSpace?.name || "").trim() || `space #${space_id}`;
    await saveSpaceLog({
      log_type: LOG_TYPE.SPACE_CALENDER_UPDATE,
      description: `Host updated calender for ${spacename}`,
      job_id: Number(`300${space_id}`),
      space_name: spacename,
      user_id,
      user_name: hostname,
      save_old_data: oldPlainForLog,
      save_new_data: newPlainForLog,
    });

    // BUG-1430 - after the save has committed; best-effort, never fails the save.
    await spaceLiveDateService.markSpaceLiveIfReady(space_id);

    return {
      status: "1",
      message: "Calendar updated successfully",
      type: "update_calendar",
      data: existingCalendar,
    };
  }

  let calendar;
  await sequelize.transaction(async (transaction) => {
    calendar = await Calendar.create(payload, { transaction });
    await syncSpaceCalendarFields(space_id, {
      workingHours: payload.working_hours,
      firstAvailableDate: payload.first_available_date,
    }, transaction);
    const after = typeof calendar.toJSON === "function" ? calendar.toJSON() : { ...calendar };
    await logSpaceActivity({
      spaceId: space_id,
      userId: user_id,
      action: "calendar_update",
      summary: `Created calendar for "${ownedSpace.name || "Space"}"`,
      before: {},
      after,
      transaction,
    });
  });

  // BUG-1281 — live's calendar save also recounts the owner's spaces_count
  // (mod_calender/model/calender.php:443). Best-effort, never fails the save.
  try {
    await userCounters.recountSpacesCount(user_id);
  } catch (err) {
    console.error("[calendar.helper.js] spaces_count recount failed:", err.message);
  }

  // BUG-1430 - after the save has committed; best-effort, never fails the save.
  await spaceLiveDateService.markSpaceLiveIfReady(space_id);

  return {
    status: "1",
    message: "Calendar created successfully",
    type: "create_calendar",
    data: calendar,
  };
};

exports.getCalendarHelper = async (data = {}) => {
  const space_id = data.space_id;
  const bookingDateFilter = pickBookingDateFilter(data);

  if (!space_id) {
    return {
      status: "0",
      code: 400,
      message: "Something went wrong. Please try again.",
    };
  }

  const bookingDateRange = bookingDateFilter ? getDateRangeForFilter(bookingDateFilter) : null;

  if (bookingDateFilter && !bookingDateRange) {
    return {
      status: "0",
      code: 400,
      message: "Please choose a valid date.",
    };
  }

  const calendars = await Calendar.findAll({
    where: { space_id },
    order: [["id", "DESC"]],
  });

  if (!calendars.length) {
    return {
      status: "0",
      code: 404,
      type: "get_calendar",
      message: "No calendar data found",
    };
  }

  const bookings = await Booking.findAll({
    where: {
      space_id,
      booking_status: {
        [Op.in]: ["1", "4"],
      },
      ...(bookingDateRange
        ? {
            booking_date: {
              // Include the neighbouring anchor dates: an overnight booking
              // can occupy the requested morning or clash with an overnight
              // slot that starts on the requested evening.
              [Op.gte]: new Date(bookingDateRange.start.getTime() - 86400000),
              [Op.lt]: new Date(bookingDateRange.end.getTime() + 86400000),
            },
          }
        : {
            // Live-scale guard (2026-09-02): with the live data a popular
            // space carries thousands of HISTORICAL bookings, and shipping
            // them made this public payload ~1MB per space visit. Every
            // consumer of booking_list (datepicker greying, block-hours
            // clash checks, availability) only ever looks FORWARD, and a
            // past booking can neither clash nor be blocked - so the
            // default (no explicit date filter) includes yesterday's anchor
            // for visits that are still active after midnight. An
            // explicit booking_date filter returns its neighbouring anchors.
            booking_date: {
              [Op.gte]: new Date(Date.parse(`${await spaceTodayKey(space_id)}T00:00:00Z`) - 86400000)
                .toISOString().slice(0, 10),
            },
          }),
    },
    attributes: ["id", "booking_id", "booking_date", "booking_status", "checkin_time", "checkout_time"],
    order: [
      ["booking_date", "ASC"],
      ["id", "ASC"],
    ],
  });

  const bookingList = buildCalendarBookingList(bookings);
  // BUG-1212: live's host-blocked dates (dtm_space_unavailable) ride along as
  // standard whole-day-closed special_working_hours entries, so the app's
  // datepicker greys those days out exactly like a calendar-saved block —
  // the same merged view the booking server-side check enforces.
  const liveBlockedDateKeys = await getLiveBlockedDateKeys(space_id);
  // calendar-list is public (guest booking flow) — never expose the owner's
  // user_id in the payload.
  const calendarsWithBookingList = calendars.map((calendar) => {
    const { user_id: _ownerUserId, ...publicCalendar } =
      typeof calendar.toJSON === "function" ? calendar.toJSON() : { ...calendar };

    return {
      ...mergeLiveBlocksIntoCalendar(publicCalendar, liveBlockedDateKeys),
      booking_list: bookingList,
    };
  });

  // Opt-in contract: older apps and the host calendar keep their original payload.
  if (data.include_booking_slots === true || data.include_booking_slots === 'true') {
    const space = await Space.findByPk(space_id, {
      attributes: ['id', 'state', 'latitude', 'longitude', 'userid', 'timeperbooking', 'gap_between_bookings', 'advance_booking_hours'], raw: true,
    });
    if (!space) return { status: '0', code: 404, type: 'get_calendar', message: 'Space not found' };
    const host = space.userid ? await User.findByPk(space.userid, { attributes: ['usertimezone'], raw: true }) : null;
    const publicRules = { ...space, hostUserTimeZone: host?.usertimezone };
    const now = new Date();
    const clock = resolveBookingTimeZoneOffsetMinutes(publicRules, now);
    const today = localDateKey(clock.offsetMinutes, now);
    const horizon = require('../config/businessRules.config').bookingWindowDaysAhead();
    const dayAt = n => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
    const upcoming = await Booking.findAll({
      where: { space_id, booking_status: { [Op.in]: ['1', '4'] },
        [Op.or]: [{ is_deleted: 0 }, { is_deleted: null }],
        booking_date: { [Op.gte]: dayAt(-1), [Op.lt]: dayAt(horizon + 2) } },
      attributes: ['booking_date', 'booking_status', 'checkin_time', 'checkout_time'], raw: true,
    });
    calendarsWithBookingList[0].booking_availability = require('./bookingCalendarSlots.helper').buildBookingCalendar({
      calendar: calendarsWithBookingList[0], space: publicRules, bookings: upcoming,
      bookingDate: bookingDateFilter, now, rescheduleDurationMinutes: data.reschedule_duration_minutes,
      selectedCheckinMinutes: data.selected_checkin_minutes,
    });
  }

  return {
    status: "1",
    message: "Calendar data found",
    type: "get_calendar",
    data: calendarsWithBookingList,
  };
};
