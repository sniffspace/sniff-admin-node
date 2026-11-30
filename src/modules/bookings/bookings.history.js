const Joi = require("joi");
const { select, queries } = require("./bookings.queries");
const { spaceTime } = require("../../helpers/space-time.helper");
const LEGACY_STATUS = { 0: "Processing", 1: "Payment Done", 2: "Payment Cancel", 3: "Booking Cancel", 4: "Booking Completed" };
const { toDisplayText } = require("../../helpers/storedText.helper");
const { SITE_ZONE } = require("../../helpers/clock.helper");
const { getLocalDateTimeCandidates } = require("../spaces/calendar/app/services/spaceTimezone.service");

const PAGE_SIZE = 10;
const ACTION_LABELS = {
  CREDIT_REVERSED: "Credit debited",
  CREATE: "Booking created", UPDATE: "Booking updated", CANCEL: "Booking cancelled", CANCELLED: "Booking cancelled",
  COMPLETE: "Visit completed", RESCHEDULE: "Visit rescheduled", INVITATION_SENT: "Invitation sent",
  INVITATION_ACCEPTED: "Invitation accepted", INVITATION_DECLINED: "Invitation declined",
  CREDIT_REQUEST: "Credit requested", REFUND_RECORDED: "Refund recorded", REFUND_SENT: "Refund marked as sent",
  REFUND_CLOSED: "Refund closed", HOST_CREDITED: "Host credited",
};
const SOURCES = {
  activity: { table: "dtm_booking_logs", owner: "booking_id", stamp: "createdAt", fields: "action, actor_role" },
  status: { table: "dtm_booking_log", owner: "book_id", stamp: "log_date", fields: "booking_status, total" },
  reschedule: { table: "dtm_reschedule_log", owner: "booking_id", stamp: "created", fields: "CAST(reschedule_date AS CHAR) AS visit, from_time, to_time" },
};
const position = Joi.object({
  id: Joi.string().pattern(/^\d{1,20}$/).required(),
  stamp: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)?$/).allow(null).required(),
});
const cursorSchema = Joi.object({
  booking: Joi.number().integer().positive().required(),
  source: Joi.string().valid(...Object.keys(SOURCES)),
  activity: position, status: position, reschedule: position,
});

/**
 * Reads one bounded stream using the table's original clock and a stable row tie-breaker.
 *
 * @param {string} source - A key from SOURCES.
 * @param {number} id - The booking row identifier.
 * @param {object|undefined} before - The last consumed position for this stream.
 * @param {boolean} revealed - Whether the session may see free-text activity details.
 * @returns {Promise<object[]>} At most one page plus one lookahead record.
 */
async function readStream(source, id, before, revealed) {
  const { table, owner, stamp, fields } = SOURCES[source];
  let seek = "";
  if (before) {
    seek = before.stamp === null ? `AND ${stamp} IS NULL AND id < :beforeId`
      : `AND (${stamp} < :beforeAt OR (${stamp} = :beforeAt AND id < :beforeId) OR ${stamp} IS NULL)`;
  }
  const summary = source === "activity" && revealed ? ", summary" : "";
  return select(`SELECT CAST(id AS CHAR) AS row_id, CAST(${stamp} AS CHAR) AS stamp, ${fields}${summary}
    FROM ${table} WHERE ${owner} = :id ${seek} ORDER BY ${stamp} DESC, id DESC LIMIT :limit`,
    { id, limit: PAGE_SIZE + 1, beforeId: before?.id, beforeAt: before?.stamp });
}

/**
 * Shapes each log for the timeline and converts its recorded clock to an instant.
 *
 * @param {string} source - The log stream.
 * @param {object} row - A booking-scoped database record.
 * @param {object} booking - The space location and booking clock fallbacks.
 * @returns {object} A public event and its internal pagination position.
 */
function eventOf(source, row, booking) {
  const instant = row.stamp && !row.stamp.startsWith("0000") ? Date.parse(row.stamp.replace(" ", "T") + "Z") : NaN;
  const ms = source === "activity" || !Number.isFinite(instant) ? instant : getLocalDateTimeCandidates(SITE_ZONE, instant)[0]?.utcMs;
  const at = Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  let label;
  let detail = "";
  let category = "Booking status";
  if (source === "activity") {
    const words = String(row.action || "Activity recorded").replace(/_/g, " ").toLowerCase();
    label = ACTION_LABELS[row.action] || words.charAt(0).toUpperCase() + words.slice(1);
    category = { host: "Host activity", guest: "Guest activity", system: "Admin or system activity" }[row.actor_role] || "Booking activity";
    detail = row.summary ? toDisplayText(row.summary) : "";
  } else if (source === "status") {
    label = LEGACY_STATUS[String(row.booking_status)] || "Status changed";
  } else {
    label = "Rescheduled";
    category = "Schedule change";
  }
  return { source, position: { id: String(row.row_id), stamp: row.stamp },
    data: { key: source + "-" + row.row_id, label, at, space_time: spaceTime(row.stamp, booking, source === "activity" ? "utc" : "sydney"), detail, category,
      amount_cents: source === "status" && row.total != null ? Math.round(Number(row.total) * 100) : null,
      visit: source === "reschedule" ? { date: row.visit?.slice(0, 10), from: row.from_time, to: row.to_time } : null } };
}

/**
 * Merges the next ten events across all three booking log tables, most recent first.
 *
 * @param {number} id - The booking row identifier.
 * @param {string|undefined} cursor - The positions already delivered for this booking.
 * @param {boolean} revealed - Whether free-text details can be shown.
 * @returns {Promise<object>} The response envelope data and the next page token.
 */
async function history(id, cursor, revealed, scope) {
  let positions = { booking: id };
  if (cursor) {
    try {
      const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      const checked = cursorSchema.validate(decoded, { convert: false });
      if (checked.error || decoded.booking !== id || decoded.source !== scope) throw new Error();
      positions = checked.value;
    } catch {
      return { status: "0", code: 400, type: "validation", message: "That history page is invalid. Open the booking again." };
    }
  }
  const booking = await queries.clockRecord(id);
  if (!booking) return { status: "0", code: 404, type: "not_found", message: "That booking does not exist." };
  const requested = scope === "legacy" ? ["status", "reschedule"] : Object.hasOwn(SOURCES, scope) ? [scope] : Object.keys(SOURCES);
  const streams = await Promise.all(requested.map(async (source) =>
    (await readStream(source, id, positions[source], revealed)).map((row) => eventOf(source, row, booking))));
  if (scope) {
    const sections = {};
    for (const [i, source] of requested.entries()) {
      const stream = streams[i];
      const slice = stream.slice(0, PAGE_SIZE);
      const next = stream.length > PAGE_SIZE ? Buffer.from(JSON.stringify({ booking: id, source, [source]: slice.at(-1).position })).toString("base64url") : null;
      sections[source] = { rows: slice.map(e => e.data), next_cursor: next };
    }
    return { status: "1", code: 200, type: "booking_history", message: "Booking history", data: (scope === "legacy" || scope === "sections") ? sections : sections[scope] };
  }
  // Stable sort keeps each source's database order for identical timestamps.
  const events = streams.flat().sort((a, b) => (b.data.at || "").localeCompare(a.data.at || ""));
  const page = events.slice(0, PAGE_SIZE);
  for (const entry of page) positions[entry.source] = entry.position;
  const next = events.length > PAGE_SIZE ? Buffer.from(JSON.stringify(positions)).toString("base64url") : null;
  return { status: "1", code: 200, type: "booking_history", message: "Booking history", data: { rows: page.map((e) => e.data), next_cursor: next } };
}
module.exports = { history };
