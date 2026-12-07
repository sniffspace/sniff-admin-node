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
const { shapeRow, bookingStatusTabs } = require("./bookings.helper");
const { identity } = require("../../services/identity.service");
const { listIdentity, listIdentityNotice } = require("../../helpers/list-identity.helper");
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
  const where = [];
  const replacements = { statuses: codesOf(q.status) }; // ENUM: matched by VALUE as text, never by index
  if (f.deleted_ids && f.deleted_ids.length) {
    where.push("b.id NOT IN (:deletedIds)");
    replacements.deletedIds = f.deleted_ids;
  }
  if (q.date_from) { where.push("b.booking_date >= :visitFrom"); replacements.visitFrom = q.date_from; }
  if (q.date_to) { where.push("b.booking_date < :visitEnd"); replacements.visitEnd = nextDay(q.date_to); }
  if (q.state) {
    /* The space's state as the spaces list reads it (every spelling live holds for that state). */
    where.push("b.space_id IN (SELECT s.id FROM dtm_spaces s WHERE LOWER(TRIM(s.state)) IN (:stateSpellings))");
    replacements.stateSpellings = STATES[q.state];
  }
  return {
    where: ["b.booking_status IN (:statuses)", ...where].join(" AND "),
    allWhere: ["b.booking_status IN (:allStatuses)", ...where].join(" AND "),
    replacements,
  };
};

const statusCounts = totals => [
  { key: "upcoming", label: "Upcoming", count: totals.upcoming },
  { key: "completed", label: "Completed", count: totals.completed },
  { key: "cancelled", label: "Cancelled", count: totals.cancelled },
];

/** Builds a Monday-first display grid using the visit dates returned by the database. */
function calendarCells(from, next, days, q) {
  const lookup = new Map(days.map(day => [day.date, day]));
  const start = new Date(from + "T00:00:00Z");
  const cells = Array((start.getUTCDay() + 6) % 7).fill(null);
  for (let date = from; date < next; date = nextDay(date)) {
    const counts = statusCounts(lookup.get(date) || { upcoming: 0, completed: 0, cancelled: 0 }).filter(item => item.count > 0);
    const countWords = counts.map(item => item.key === 'upcoming' ? item.count + (item.count === 1 ? ' upcoming booking' : ' upcoming bookings') : item.count + ' ' + item.label.toLowerCase());
    cells.push({ date, number: Number(date.slice(-2)), counts, label: date.split('-').reverse().join('/') + ': ' + (countWords.join(', ') || 'no bookings'),
      outside_range: Boolean(q.date_from && date < q.date_from || q.date_to && date > q.date_to) });
  }
  return cells;
}

/** Supplies valid month navigation and the default selected day on the site clock.
 * @param {string} key - Current displayed month.
 * @param {string} today - The current Sydney date.
 * @param {object} query - Optional date bounds.
 * @returns {object} Display labels and permitted month destinations.
 */
function monthNavigation(key, today, query = {}) {
  const [year, month] = key.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, 1));
  const shifted = by => new Date(Date.UTC(year, month - 1 + by, 1)).toISOString().slice(0, 7);
  const prev = shifted(-1), next = shifted(1);
  let defaultDay = today.startsWith(key) ? today : key + '-01';
  if (query.date_from?.startsWith(key) && defaultDay < query.date_from) defaultDay = query.date_from;
  if (query.date_to?.startsWith(key) && defaultDay > query.date_to) defaultDay = query.date_to;
  return { title: date.toLocaleDateString('en-AU', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
    previous_month: prev < (query.date_from?.slice(0, 7) || '1900-01') ? null : prev,
    next_month: next > (query.date_to?.slice(0, 7) || '2099-12') ? null : next,
    today_month: today.slice(0, 7), default_day: defaultDay };
}

/** Bookings per day for one month. */
const month = async (q) => {
  const today = siteNow().slice(0, 10);
  const key = q.month === "current" ? today.slice(0, 7) : q.month;
  const { from, next } = monthBounds(key);
  /* One grouped read keeps the other tab counts visible when a status is selected. */
  const { where, replacements } = await scope({ ...q, status: undefined });
  const rows = await select(
    `SELECT DATE_FORMAT(b.booking_date, '%Y-%m-%d') AS d,
            SUM(b.booking_status = '1') AS upcoming, SUM(b.booking_status = '4') AS completed, SUM(b.booking_status = '3') AS cancelled
       FROM dtm_booking b FORCE INDEX (idx_booking_status_date)
      WHERE ${where} AND b.booking_date >= :from AND b.booking_date < :next
      GROUP BY d ORDER BY d`,
    { ...replacements, from, next },
  );
  const allDays = rows.map(r => ({ date: r.d, upcoming: Number(r.upcoming || 0), completed: Number(r.completed || 0), cancelled: Number(r.cancelled || 0) }));
  const selected = new Set(q.status?.length ? q.status : Object.keys(STATUS_CODES));
  const totals = { upcoming: 0, completed: 0, cancelled: 0 };
  const tabCounts = { upcoming: 0, completed: 0, cancelled: 0 };
  const days = [];
  for (const day of allDays) {
    const visible = { date: day.date, upcoming: 0, completed: 0, cancelled: 0 };
    for (const key of Object.keys(tabCounts)) {
      tabCounts[key] += day[key];
      if (selected.has(key)) {
        visible[key] = day[key];
        totals[key] += day[key];
      }
    }
    if (visible.upcoming || visible.completed || visible.cancelled) days.push(visible);
  }
  const cells = calendarCells(from, next, days, q);
  const weeks = [];
  for (let index = 0; index < cells.length; index += 7) weeks.push(cells.slice(index, index + 7));
  return ok("Month", "booking_calendar_month", { month: key, navigation: monthNavigation(key, today, q), days, totals, cells, weeks,
    status_tabs: bookingStatusTabs(tabCounts), today });
};

const peopleOf = (rows) => rows.flatMap((r) => [r.user_id, r.space_owner_id]).filter(Boolean);

/** One day's bookings, in visit-time order. */
const day = async (q, revealed = false) => {
  const { where, allWhere, replacements } = await scope(q);
  const limit = dayLimit();
  const source = "FROM dtm_booking b FORCE INDEX (idx_booking_status_date)";
  const dateWindow = "b.booking_date >= :day AND b.booking_date < :next";
  const visitOrder = "STR_TO_DATE(b.checkin_time, '%l:%i %p'), b.id";
  /* Start with the counts so an empty selected status still supplies the other tabs. */
  const rows = await select(
    `SELECT ${LIST_COLUMNS}, tally.day_upcoming, tally.day_completed, tally.day_cancelled
       FROM (SELECT SUM(b.booking_status = '1') AS day_upcoming,
                    SUM(b.booking_status = '4') AS day_completed,
                    SUM(b.booking_status = '3') AS day_cancelled
               ${source} WHERE ${allWhere} AND ${dateWindow}) tally
       LEFT JOIN (SELECT b.id ${source} WHERE ${where} AND ${dateWindow}
                   ORDER BY ${visitOrder} LIMIT :limit) visits ON 1 = 1
       LEFT JOIN dtm_booking b ON b.id = visits.id ${CLOCK_JOINS}
       ORDER BY ${visitOrder}`,
    { ...replacements, allStatuses: codesOf(), day: q.date, next: nextDay(q.date), limit },
  );
  const allCounts = {
    upcoming: Number(rows[0]?.day_upcoming || 0),
    completed: Number(rows[0]?.day_completed || 0),
    cancelled: Number(rows[0]?.day_cancelled || 0),
  };
  const counts = statusCounts(allCounts);
  const total = counts.reduce((sum, item) => sum + (!q.status?.length || q.status.includes(item.key) ? item.count : 0), 0);
  /* Hidden: the sign-in store is not asked; the booking row's own masked copies are shown. After the code, the day's
     people are read as a list's are (identity.forList - owner, 4 Dec 2026). */
  const visible = rows.filter(row => row.id != null);
  const lookup = revealed ? await identity.forList(peopleOf(visible)) : null;
  return ok("Day", "booking_calendar_day", {
    date: q.date,
    rows: visible.map((r) => shapeRow(r, lookup, revealed)),
    total,
    shown: visible.length,
    status_counts: counts,
    status_tabs: bookingStatusTabs(allCounts),
    /* More than the panel holds: the list page, filtered to that day, has them all. */
    truncated: total > visible.length,
    ...listIdentity(revealed, lookup),
    notice: listIdentityNotice(revealed, lookup),
  });
};

module.exports = { monthNavigation, month, day, scope, monthBounds, nextDay };
