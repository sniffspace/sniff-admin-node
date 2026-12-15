const { queries } = require("./customers.queries");
const { dayOrNull } = require("../../helpers/db-date.helper");
const { getBookingStartContext, parseTime12Hour } = require("../bookings/app/cancelRules");
const { australianStoredOffset, resolveBookingTimeZoneOffsetMinutes } = require("../spaces/calendar/app/services/spaceTimezone.service");

const zones = new Map();
const BATCH = 250;
const MAX_CANDIDATES = 5000;
const PREVIEW_BUDGET_MS = 1500;

/**
 * Formats a stored space-local booking time, accepting older 24-hour records.
 *
 * @param {string} value - The booking's check-in or checkout time.
 * @returns {string|null} A normalised wall clock, or null for a malformed time.
 */
function clock(value) {
  const parsed = parseTime12Hour(value);
  const legacy = /^(\d{1,2}):(\d{2})(?::00)?$/.exec(String(value || "").trim());
  if (!parsed && !legacy) return null;
  const hours = parsed?.hours ?? Number(legacy[1]);
  const minutes = parsed?.minutes ?? Number(legacy[2]);
  if (hours > 23 || minutes > 59) return null;
  return `${hours % 12 || 12}:${String(minutes).padStart(2, "0")} ${hours < 12 ? "am" : "pm"}`;
}

/**
 * Resolves the actual visit instant using the space's region, including a repeated or skipped DST hour.
 *
 * @param {object} row - Booking and linked location from the database.
 * @param {number} now - The request's fixed UTC clock in milliseconds.
 * @returns {object|null} A future visit with its sortable instant, or null.
 */
function futureVisit(row, now) {
  const day = dayOrNull(row.booking_date);
  const from = clock(row.checkin_time);
  if (!day || !from) return null;
  const zone = resolveBookingTimeZoneOffsetMinutes({
    ...row, bookingDate: day, storedBookingTimeZone: australianStoredOffset(row.booking_time_zone),
  });
  const start = getBookingStartContext(day, from, zone.timeZone || String(zone.offsetMinutes),
    { preferredOffsetMinutes: row.booking_time_zone });
  if (!start || start.bookingStartUtcMs <= now) return null;
  return { row, day, from, zone, instant: start.bookingStartUtcMs };
}

/**
 * Formats only the requested page, without exposing contact data or coordinates.
 *
 * @param {object} visit - A validated future visit.
 * @returns {object} Display-ready booking details.
 */
function displayVisit({ row, day, from, zone, instant }) {
  const region = zone.timeZone;
  let label;
  if (region) {
    if (!zones.has(region)) zones.set(region, new Intl.DateTimeFormat("en-AU", { timeZone: region, timeZoneName: "short" }));
    label = zones.get(region).formatToParts(instant).find(part => part.type === "timeZoneName").value;
    if (zone.source === "default") label += " (Sydney fallback)";
  } else {
    label = `UTC+${String(Math.floor(zone.offsetMinutes / 60)).padStart(2, "0")}:${String(zone.offsetMinutes % 60).padStart(2, "0")}`;
  }
  return {
    id: Number(row.id), booking_id: String(row.booking_id || row.id), space_id: Number(row.space_id) || null,
    space_name: row.space_name || "", start_local: day.split("-").reverse().join("/") + ", " + from,
    end_local: clock(row.checkout_time) || "", time_zone: label,
  };
}

/**
 * Orders visits by real start across Australian time zones before paging.
 *
 * @param {number} id - The customer ID.
 * @param {object} query - Validated role, optional space and paging.
 * @returns {Promise<object|null>} One page and its exact total, or null if the preview limit was reached.
 */
async function futurePage(id, query) {
  const now = Date.now();
  const deadline = performance.now() + PREVIEW_BUDGET_MS;
  const { page, per_page } = query;
  const offset = (page - 1) * per_page;
  const keep = offset >= MAX_CANDIDATES ? 0 : offset + per_page;
  // Australia's local day is never behind UTC. Individual start times still require the space clock.
  const firstDay = new Date(now).toISOString().slice(0, 10);
  const visits = [];
  let afterId = 0, seen = 0, total = 0;
  while (seen <= MAX_CANDIDATES) {
    const remainingMs = Math.floor(deadline - performance.now());
    if (remainingMs < 1) return null;
    const limit = Math.min(BATCH, MAX_CANDIDATES + 1 - seen);
    const rows = await queries.upcomingBatch(id, query, { firstDay, afterId, limit, remainingMs });
    seen += rows.length;
    if (seen > MAX_CANDIDATES || performance.now() >= deadline) return null;
    for (const row of rows) {
      const visit = futureVisit(row, now);
      if (visit) {
        total++;
        visits.push(visit);
      }
    }
    // Local dates can interleave across time zones. Retain only the prefix needed by the requested page.
    visits.sort((a, b) => a.instant - b.instant || a.row.id - b.row.id);
    if (visits.length > keep) visits.length = keep;
    if (performance.now() >= deadline) return null;
    if (rows.length < limit) break;
    afterId = Number(rows.at(-1).id);
  }
  return { rows: visits.slice(offset).map(displayVisit), total, page, per_page };
}

module.exports = { futurePage };
