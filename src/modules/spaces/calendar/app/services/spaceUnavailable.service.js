// BUG-1212 (deploy-certification finding EH-LIVE-2) — honour live's
// host-blocked dates.
//
// Live stores per-date host blocks in `dtm_space_unavailable` (one row per
// blocked day; live's own booking flow refuses those dates via
// checkSpaceOndate, mod_api2 model/api.php). This stack kept its blocks inside
// `dtm_calender.special_working_hours` and never read that table — so the
// 18,973 rows live has already written (309 of them in the future) would have
// become bookable the day our code went live. Proven with real data in
// CHANGE-1211: space 373 is blocked 29–31 Aug 2026 on live but had an empty
// block list here.
//
// The fix is a MERGE, not a second rulebook: the blocked days are read here
// and injected into the calendar's `special_working_hours` as the standard
// whole-day-closed entry shape ({specialdate, mark_as_close: 1, allday: "1"}).
// Everything downstream then enforces them through the code that already
// exists — validateBookingWindow rejects the date server-side (booking create
// AND reschedule), and the calendar-list response carries the same entries so
// the app's datepicker shows the day as closed. One source of truth, zero new
// enforcement logic.
//
// This table is booking authority. If it cannot be read, create/reschedule
// must stop: treating an unknown date as open could create a booking on a
// host-blocked day.

const { sequelize } = require("../bootstrap/database");
const { siteLocalDateKey } = require("../helpers/siteClock.helper");
const { normaliseCalendarDate } = require("../helpers/calendarDate.helper");

// How far ahead blocks are honoured. The guest booking window is 90 days
// (BOOKING_WINDOW_DAYS_AHEAD); 400 gives comfortable headroom without
// expanding years of rows.
const BLOCK_HORIZON_DAYS = 400;
// Live rows are single-day (start_date = end_date on all 18,973 real rows);
// ranges are still expanded, capped so a corrupt row can never explode.
const MAX_RANGE_DAYS = 366;

function toDateKey(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
  }
  // CHANGE-2101 - an unpadded month/day ("2024-7-23", live) is the same day.
  const match = String(value ?? "").match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/);
  return match ? `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}` : "";
}

function addDaysKey(dateKey, days) {
  const [y, m, d] = dateKey.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

/**
 * Future blocked-date keys (YYYY-MM-DD) for one space, from live's
 * dtm_space_unavailable. Past rows are irrelevant to a forward-looking
 * booking and are not returned. Authority failures reject with a controlled
 * 503 so callers cannot silently proceed with an empty block list.
 */
async function getLiveBlockedDateKeys(spaceId) {
  const normalizedSpaceId = Number(spaceId || 0);
  if (!normalizedSpaceId) return [];

  try {
    const rows = await sequelize.query(
      // BUG-1907 - the site's today, not the database server's. Our connection
      // is pinned to +00:00, so CURDATE() is the UTC date, which is YESTERDAY
      // for the first ten hours of every Sydney day - and the far end of this
      // window was then a day short.
      `SELECT start_date, end_date
         FROM dtm_space_unavailable
        WHERE space_id = :spaceId
          AND end_date >= :today
          AND start_date <= DATE_ADD(:today, INTERVAL :horizon DAY)`,
      {
        replacements: { spaceId: normalizedSpaceId, horizon: BLOCK_HORIZON_DAYS, today: siteLocalDateKey() },
        type: sequelize.QueryTypes.SELECT,
      }
    );

    const keys = new Set();
    for (const row of rows) {
      const start = toDateKey(row.start_date);
      if (!start) continue;
      const end = toDateKey(row.end_date) || start;
      let cursor = start;
      for (let i = 0; i < MAX_RANGE_DAYS && cursor <= end; i += 1) {
        keys.add(cursor);
        cursor = addDaysKey(cursor, 1);
      }
    }
    return [...keys].sort();
  } catch (error) {
    console.error("[space-unavailable] blocked-date lookup failed:", error.message);
    error.status = 503;
    error.type = "space_availability_unavailable";
    error.message = "Space availability could not be verified. Please try again.";
    throw error;
  }
}

/** Batch the same legacy authority for date search without one read per space. */
async function getLiveBlockedDateKeysBySpaceIds(spaceIds, selectedDate) {
  const ids = [...new Set((spaceIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  const dateKey = normaliseCalendarDate(selectedDate);
  const result = new Map();
  if (!ids.length || !dateKey) return result;

  const fromDate = addDaysKey(dateKey, -1);
  const throughDate = addDaysKey(dateKey, 1);
  try {
    const rows = await sequelize.query(
      `SELECT space_id, start_date, end_date
         FROM dtm_space_unavailable
        WHERE space_id IN (:spaceIds)
          AND end_date >= :fromDate
          AND start_date <= :throughDate`,
      {
        replacements: { spaceIds: ids, fromDate, throughDate },
        type: sequelize.QueryTypes.SELECT,
      }
    );
    const allowedIds = new Set(ids);
    for (const row of rows) {
      const spaceId = Number(row.space_id);
      if (!allowedIds.has(spaceId)) continue;
      const start = normaliseCalendarDate(toDateKey(row.start_date));
      const end = normaliseCalendarDate(toDateKey(row.end_date)) || start;
      if (!start || !end || end < start) continue;
      if (!result.has(spaceId)) result.set(spaceId, new Set());
      // Clip before expanding so an old long range still closes the selected day.
      const last = end < throughDate ? end : throughDate;
      for (let cursor = start > fromDate ? start : fromDate; cursor <= last; cursor = addDaysKey(cursor, 1)) {
        result.get(spaceId).add(cursor);
      }
    }
    return new Map([...result].map(([spaceId, keys]) => [spaceId, [...keys].sort()]));
  } catch (error) {
    console.error("[space-unavailable] blocked-date lookup failed:", error.message);
    error.status = 503;
    error.type = "space_availability_unavailable";
    error.message = "Space availability could not be verified. Please try again.";
    throw error;
  }
}

function parseSpecialHoursValue(raw) {
  if (Array.isArray(raw)) return [...raw];
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Returns a calendar object whose special_working_hours additionally closes
 * every blocked date — the exact entry shape validateBookingWindow and the
 * app's own availability mirror already understand. The stored calendar is
 * never modified; the merge exists only in the served/validated value.
 * With no calendar row at all, a minimal one is built so the blocks are still
 * enforced (the missing working-hours rules stay unenforced, by design).
 */
function mergeLiveBlocksIntoCalendar(calendarRow, blockedDateKeys = []) {
  if (!blockedDateKeys.length) return calendarRow || null;

  const base =
    calendarRow && typeof calendarRow.toJSON === "function"
      ? calendarRow.toJSON()
      : calendarRow
        ? { ...calendarRow }
        : {};
  const entries = parseSpecialHoursValue(base.special_working_hours);
  const alreadyClosed = new Set(
    entries
      .filter((entry) => Number(entry?.mark_as_close) === 1 && String(entry?.allday) !== "2")
      .map((entry) => toDateKey(entry?.specialdate || entry?.start_date))
      .filter(Boolean)
  );

  for (const key of blockedDateKeys) {
    if (alreadyClosed.has(key)) continue;
    entries.push({
      specialdate: key,
      start_date: key,
      end_date: key,
      mark_as_close: 1,
      issingleday: 1,
      allday: "1",
      // marks the entry's origin for debugging — ignored by every consumer
      source: "dtm_space_unavailable",
    });
  }

  return { ...base, special_working_hours: entries };
}

module.exports = {
  getLiveBlockedDateKeys,
  getLiveBlockedDateKeysBySpaceIds,
  mergeLiveBlocksIntoCalendar,
  BLOCK_HORIZON_DAYS,
};
