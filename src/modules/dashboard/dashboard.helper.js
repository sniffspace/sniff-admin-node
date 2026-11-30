// Dashboard: filters -> calendar-day ranges, cached and single-flighted results,
// and one failing tile never takes the others down.
const queries = require("./dashboard.queries");
const { siteNow } = require("../../helpers/clock.helper");
const { positiveInt } = require("../../config/env");

/* ---------------- calendar days (no time zone involved once we have "today") ---------------- */

const DAY_MS = 86400000;
const toDate = (key) => new Date(`${key}T00:00:00Z`);
const toKey = (date) => date.toISOString().slice(0, 10);
const addDays = (key, days) => toKey(new Date(toDate(key).getTime() + days * DAY_MS));
const daysBetween = (fromKey, toKeyExclusive) => Math.round((toDate(toKeyExclusive) - toDate(fromKey)) / DAY_MS);
const monthStart = (key) => `${key.slice(0, 7)}-01`;
const addMonths = (key, months) => {
  const d = toDate(monthStart(key));
  d.setUTCMonth(d.getUTCMonth() + months);
  return toKey(d);
};
/** The site's (Sydney) calendar day. Exported as a property so tests can pin "today". */
const clock = { today: () => siteNow().slice(0, 10) };

const PERIODS = Object.freeze(["this_month", "last_month", "last_30_days", "this_year", "custom"]);
const MAX_CUSTOM_DAYS = 3 * 366;

/**
 * @returns {{period, from, to, toInclusive, label}} from/to are [from, to) calendar days.
 */
const resolvePeriod = ({ period = "this_month", from, to }, today = clock.today()) => {
  switch (period) {
    case "last_month": {
      const start = addMonths(today, -1);
      const end = monthStart(today);
      return { period, from: start, to: end, toInclusive: addDays(end, -1) };
    }
    case "last_30_days": {
      const end = addDays(today, 1);
      return { period, from: addDays(end, -30), to: end, toInclusive: today };
    }
    case "this_year": {
      const start = `${today.slice(0, 4)}-01-01`;
      return { period, from: start, to: addDays(today, 1), toInclusive: today };
    }
    case "custom":
      return { period, from, to: addDays(to, 1), toInclusive: to };
    case "this_month":
    default: {
      const start = monthStart(today);
      return { period: "this_month", from: start, to: addDays(today, 1), toInclusive: today };
    }
  }
};

/**
 * What "vs previous period" compares against - like for like:
 *   this month (1st..today)  -> the same days of last month (clamped to its length)
 *   last month               -> the month before it
 *   this year (1 Jan..today) -> last year's 1 Jan..same date
 *   last 30 days / custom    -> the same number of days immediately before
 */
const previousPeriod = ({ period, from, to }) => {
  if (period === "this_month" || period === "last_month") {
    const prevStart = addMonths(from, -1);
    const length = daysBetween(from, to);
    const prevMonthDays = daysBetween(prevStart, from);
    return { from: prevStart, to: addDays(prevStart, Math.min(length, prevMonthDays)) };
  }
  if (period === "this_year") {
    const prevStart = `${Number(from.slice(0, 4)) - 1}-01-01`;
    const sameDay = `${Number(to.slice(0, 4)) - 1}${to.slice(4)}`;
    /* 29 Feb has no twin in the previous year: fall back to 1 Mar. */
    const end = Number.isNaN(new Date(`${sameDay}T00:00:00Z`).getTime()) || toKey(toDate(sameDay)) !== sameDay ? `${sameDay.slice(0, 4)}-03-01` : sameDay;
    return { from: prevStart, to: end };
  }
  const length = daysBetween(from, to);
  return { from: addDays(from, -length), to: from };
};

/* ---------------- states (stored spelled more than one way: "NSW" and "New South Wales") ---------------- */

const STATES = Object.freeze({
  NSW: ["nsw", "new south wales"],
  VIC: ["vic", "victoria"],
  QLD: ["qld", "queensland"],
  WA: ["wa", "western australia"],
  SA: ["sa", "south australia"],
  TAS: ["tas", "tasmania"],
  ACT: ["act", "australian capital territory"],
  NT: ["nt", "northern territory"],
});
const STATE_CODES = Object.freeze(Object.keys(STATES));

/* ---------------- cache + single flight ---------------- */

const cacheSeconds = () => positiveInt(process.env.DASHBOARD_CACHE_SECONDS, 120);
const MIN_REFRESH_SECONDS = 10;
const cache = new Map(); // key -> { at, value }
const pending = new Map(); // key -> Promise

const cached = async (key, compute, { refresh = false } = {}) => {
  const hit = cache.get(key);
  const age = hit ? (Date.now() - hit.at) / 1000 : Infinity;
  /* A refresh is honoured only for data older than 10 s, so a button held down cannot hammer the database. */
  if (hit && age < cacheSeconds() && !(refresh && age >= MIN_REFRESH_SECONDS)) return { ...hit.value, cached: true };
  if (pending.has(key)) return { ...(await pending.get(key)), cached: true };
  const work = compute()
    .then((value) => {
      cache.set(key, { at: Date.now(), value });
      if (cache.size > 200) cache.delete(cache.keys().next().value);
      return value;
    })
    .finally(() => pending.delete(key));
  pending.set(key, work);
  return { ...(await work), cached: false };
};
const clearCache = () => {
  cache.clear();
  pending.clear();
};

/** Runs one tile; a failure becomes null + a message, never a failed dashboard. */
const tile = async (name, run, errors) => {
  try {
    return await run();
  } catch (error) {
    console.error(`[dashboard] tile "${name}" failed: ${error && error.message}`);
    errors[name] = /max_execution_time|maximum statement execution time/i.test(String(error && error.message))
      ? "This number took too long to count. Try a shorter period."
      : "This number could not be loaded.";
    return null;
  }
};

/**
 * Compares two totals in the same unit, including a period with no baseline.
 *
 * @param {number} current - The selected period's value.
 * @param {number} previous - The comparison period's value.
 * @returns {number|null} Percentage change, or null for a new non-zero value.
 */
function percentageChange(current, previous) {
  if (previous === 0) return current === 0 ? 0 : null;
  return Math.round((current - previous) * 1000 / previous) / 10;
}

const summary = async ({ period, from, to, state, refresh }) => {
  const today = clock.today();
  const range = resolvePeriod({ period, from, to }, today);
  const before = previousPeriod(range);
  const stateSpellings = state ? STATES[state] : null;
  const monthEnd = addDays(addMonths(today, 1), -1);

  const key = JSON.stringify({ k: "summary", today, ...range, state: state || null });
  return cached(
    key,
    async () => {
      const errors = {};
      const [customers, dogs, spaces, bookings, current, previous, topSpaces] = await Promise.all([
        tile("customers", () => queries.customers({ from: range.from, to: range.to }), errors),
        tile("dogs", () => queries.dogs({ today, monthEnd }), errors),
        tile("spaces", () => queries.spaces({ stateSpellings }), errors),
        tile("bookings", () => queries.bookings({ today, from: range.from, to: range.to, stateSpellings }), errors),
        tile("money", () => queries.money({ from: range.from, to: range.to, stateSpellings }), errors),
        tile("money_previous", () => queries.money({ from: before.from, to: before.to, stateSpellings }), errors),
        tile("top_spaces", () => queries.topSpaces({ from: range.from, to: range.to, stateSpellings }), errors),
      ]);
      const outcomes = bookings && [
        { key: 'upcoming', label: 'Upcoming', count: bookings.upcoming_in_period },
        { key: 'completed', label: 'Completed', count: bookings.completed_in_period },
        { key: 'cancelled', label: 'Cancelled', count: bookings.cancelled_in_period },
      ];
      const total = outcomes?.reduce((sum, item) => sum + item.count, 0) || 0;
      return {
        filters: { period: range.period, from: range.from, to: range.toInclusive, state: state || null },
        top_spaces: topSpaces && topSpaces.map(row => ({ ...row, percent: Math.round(1000 * row.count / topSpaces[0].count) / 10 })),
        booking_outcomes: outcomes && { total, rows: outcomes.map(item => ({ ...item, percent: total ? Math.round(item.count * 1000 / total) / 10 : 0 })) },
        compared_with: { from: before.from, to: addDays(before.to, -1) },
        today,
        generated_at: new Date().toISOString(),
        tiles: { customers, dogs, spaces, bookings, money: current === null ? null : { current, previous, comparison: previous && { commission: percentageChange(current.commission_cents, previous.commission_cents), sales: percentageChange(current.sales_cents, previous.sales_cents) } } },
        errors,
      };
    },
    { refresh },
  );
};

const income = async ({ year, state, refresh }) => {
  const today = clock.today();
  const wanted = year || Number(today.slice(0, 4));
  const stateSpellings = state ? STATES[state] : null;
  const key = JSON.stringify({ k: "income", year: wanted, state: state || null, today });
  return cached(
    key,
    async () => {
      const [rows, years] = await Promise.all([
        queries.incomeByMonth({ from: `${wanted}-01-01`, to: `${wanted + 1}-01-01`, stateSpellings }),
        queries.incomeYears(),
      ]);
      const byMonth = new Map(rows.map((r) => [Number(r.month), r]));
      const months = Array.from({ length: 12 }, (_, i) => {
        const r = byMonth.get(i + 1);
        return {
          month: i + 1,
          bookings: r ? Number(r.bookings) : 0,
          commission_cents: r ? Number(r.commission_cents) : 0,
          sales_cents: r ? Number(r.sales_cents) : 0,
        };
      });
      const totals = months.reduce(
        (acc, m) => ({ bookings: acc.bookings + m.bookings, commission_cents: acc.commission_cents + m.commission_cents, sales_cents: acc.sales_cents + m.sales_cents }),
        { bookings: 0, commission_cents: 0, sales_cents: 0 },
      );
      const peak = Math.max(...months.map(row => row.bookings));
      const bookingTrend = months.map(row => ({
        label: new Intl.DateTimeFormat('en-AU', { month: 'short', timeZone: 'UTC' }).format(Date.UTC(wanted, row.month - 1, 1)),
        count: row.bookings,
        percent: peak ? Math.round(row.bookings * 1000 / peak) / 10 : 0,
      }));
      return { year: wanted, state: state || null, years, months, totals, booking_trend: bookingTrend, generated_at: new Date().toISOString() };
    },
    { refresh },
  );
};

module.exports = {
  summary,
  income,
  resolvePeriod,
  previousPeriod,
  clearCache,
  clock,
  PERIODS,
  STATES,
  STATE_CODES,
  MAX_CUSTOM_DAYS,
  daysBetween,
  addDays,
};
