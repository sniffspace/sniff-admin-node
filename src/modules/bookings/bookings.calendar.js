// The booking calendar (myAdmin's booking_calendar / booking_calendar_data): every
// booking of a month on one grid, then one day's bookings. Read-only.
//
//   month  one grouped read on idx_booking_status_date (status + visit day): how many
//          upcoming / completed / cancelled visits each day holds, never the rows.
//   day    that day's bookings with the list's own columns and shaping, so a booking
//          reads the same here as on the list and its page (and the guest / host
//          surname follows the access code, CHANGE-2820).
//
// dtm_booking.booking_date is already the visit's own day in the SPACE's calendar
// (see bookings.queries.js), so no clock conversion decides which day a booking
// belongs to. "Today" is the site clock (Sydney) and only drives the highlight.
// myAdmin read every booking of the two months FullCalendar asked for and sent each
// as an event; this answers counts for the month and rows for one day instead.
const { select, LIST_COLUMNS, CLOCK_JOINS, prepare, STATUS_CODES } = require("./bookings.queries");
const { shapeRow } = require("./bookings.helper");
const { identity } = require("../../services/identity.service");
const { STATES } = require("../dashboard/dashboard.helper");
const { siteNow } = require("../../helpers/clock.helper");
const { positiveInt } = require("../../config/env");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });

/* A day holds at most this many rows on the panel; the list page has the rest. */
const dayLimit = () => positiveInt(process.env.BOOKING_CALENDAR_DAY_MAX, 500);

const codesOf = (statuses) => (statuses && statuses.length ? statuses : Object.keys(STATUS_CODES)).map((s) => STATUS_CODES[s]);
const nextDay = (dayKey) => {
  const d = new Date(`${dayKey}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};
const monthBounds = (monthKey) => {
  const [y, m] = monthKey.split("-").map(Number);
  return { from: `${monthKey}-01`, next: m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01` };
};

/** WHERE shared by both reads: the statuses (all three when none chosen), deleted rows out, a state. */
const scope = async (q) => {
  const f = await prepare({});
  const where = ["b.booking_status IN (:statuses)"];
  const replacements = { statuses: codesOf(q.status) }; // ENUM: matched by VALUE as text, never by index
  if (f.deleted_ids && f.deleted_ids.length) {
    where.push("b.id NOT IN (:deletedIds)");
    replacements.deletedIds = f.deleted_ids;
  }
  if (q.state) {
    /* The space's state as the spaces list reads it (every spelling live holds for that state). */
    where.push("b.space_id IN (SELECT s.id FROM dtm_spaces s WHERE LOWER(TRIM(s.state)) IN (:stateSpellings))");
    replacements.stateSpellings = STATES[q.state];
  }
  return { where: where.join(" AND "), replacements };
};

const statusCounts = totals => [
  { key: "upcoming", label: "Upcoming", count: totals.upcoming },
  { key: "completed", label: "Completed", count: totals.completed },
  { key: "cancelled", label: "Cancelled", count: totals.cancelled },
];

/** Builds a Monday-first display grid using the visit dates returned by the database. */
function calendarCells(from, next, days) {
  const lookup = new Map(days.map(day => [day.date, day]));
  const start = new Date(from + "T00:00:00Z");
  const cells = Array((start.getUTCDay() + 6) % 7).fill(null);
  for (let date = from; date < next; date = nextDay(date)) {
    const counts = statusCounts(lookup.get(date) || { upcoming: 0, completed: 0, cancelled: 0 }).filter(item => item.count > 0);
    cells.push({ date, number: Number(date.slice(-2)), counts });
  }
  return cells;
}

/** Bookings per day for one month. */
const month = async (q) => {
  const { from, next } = monthBounds(q.month);
  const { where, replacements } = await scope(q);
  const rows = await select(
    `SELECT DATE_FORMAT(b.booking_date, '%Y-%m-%d') AS d,
            SUM(b.booking_status = '1') AS upcoming, SUM(b.booking_status = '4') AS completed, SUM(b.booking_status = '3') AS cancelled
       FROM dtm_booking b FORCE INDEX (idx_booking_status_date)
      WHERE ${where} AND b.booking_date >= :from AND b.booking_date < :next
      GROUP BY d ORDER BY d`,
    { ...replacements, from, next },
  );
  const days = rows.map((r) => ({ date: r.d, upcoming: Number(r.upcoming || 0), completed: Number(r.completed || 0), cancelled: Number(r.cancelled || 0) }));
  const totals = days.reduce((t, d) => ({ upcoming: t.upcoming + d.upcoming, completed: t.completed + d.completed, cancelled: t.cancelled + d.cancelled }), { upcoming: 0, completed: 0, cancelled: 0 });
  const counts = statusCounts(totals);
  const all = counts.reduce((sum, item) => sum + item.count, 0);
  return ok("Month", "booking_calendar_month", { month: q.month, days, totals, cells: calendarCells(from, next, days),
    status_tabs: [{ key: "", label: "All", count: all }, ...counts], today: siteNow().slice(0, 10) });
};

const peopleOf = (rows) => rows.flatMap((r) => [r.user_id, r.space_owner_id]).filter(Boolean);

/** One day's bookings, in visit-time order. */
const day = async (q, revealed = false) => {
  const { where, replacements } = await scope(q);
  const limit = dayLimit();
  const source = "FROM dtm_booking b FORCE INDEX (idx_booking_status_date)";
  const criteria = "WHERE " + where + " AND b.booking_date >= :day AND b.booking_date < :next";
  const rows = await select(
    `SELECT ${LIST_COLUMNS}, tally.day_upcoming, tally.day_completed, tally.day_cancelled
       ${source} ${CLOCK_JOINS}
       CROSS JOIN (SELECT SUM(b.booking_status = '1') AS day_upcoming,
                          SUM(b.booking_status = '4') AS day_completed,
                          SUM(b.booking_status = '3') AS day_cancelled
                   ${source} ${criteria}) tally
       ${criteria}
       ORDER BY STR_TO_DATE(b.checkin_time, '%l:%i %p'), b.id
       LIMIT :limit`,
    { ...replacements, day: q.date, next: nextDay(q.date), limit },
  );
  const counts = statusCounts({
    upcoming: Number(rows[0]?.day_upcoming || 0),
    completed: Number(rows[0]?.day_completed || 0),
    cancelled: Number(rows[0]?.day_cancelled || 0),
  });
  const total = counts.reduce((sum, item) => sum + item.count, 0);
  /* Hidden: the sign-in store is not asked; the booking row's own masked copies are shown. */
  const visible = rows;
  const lookup = revealed ? await identity.lookup(peopleOf(visible)) : null;
  return ok("Day", "booking_calendar_day", {
    date: q.date,
    rows: visible.map((r) => shapeRow(r, lookup, revealed)),
    total,
    shown: visible.length,
    status_counts: counts,
    /* More than the panel holds: the list page, filtered to that day, has them all. */
    truncated: total > visible.length,
    identity_revealed: revealed,
    notice: revealed && lookup && !lookup.ok ? "Real names and emails could not be loaded from the sign-in service right now." : null,
  });
};

module.exports = { month, day, scope, monthBounds, nextDay };
