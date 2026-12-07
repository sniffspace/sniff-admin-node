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
    if (period === "last_month") return { from: prevStart, to: from };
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

/**
 * Builds the labelled parts of a single population for dashboard charts.
 *
 * @param {number} total - The database count for the population.
 * @param {Array} parts - Disjoint status groups with their recorded counts.
 * @returns {object} The total and the percentage of that total for each group.
 */
function distribution(total, parts) {
  return { total, rows: parts.map(([key, label, count]) => ({
    key, label, count, percent: total ? Math.round(count * 1000 / total) / 10 : 0,
  })) };
}

const filterOptions = {
  periods: [{ value: 'this_month', label: 'This month' }, { value: 'last_month', label: 'Last month' },
    { value: 'last_30_days', label: 'Last 30 days' }, { value: 'this_year', label: 'This year' }, { value: 'custom', label: 'Custom dates' }],
  states: Object.entries(STATES).map(([value, names]) => ({
    value, label: names[1].replace(/\b\w/g, char => char.toUpperCase()),
  })),
};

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
        filter_options: filterOptions,
        charts: {
          customers: customers && distribution(customers.total, [
            ['verified', 'Verified', customers.verified], ['unverified', 'Not verified', customers.unverified],
          ]),
          dogs: dogs && distribution(dogs.total, [
            ['active', 'Active', dogs.active], ['suspended', 'Suspended', dogs.suspended], ['inactive', 'Inactive', dogs.inactive],
            ...(dogs.total > dogs.active + dogs.suspended + dogs.inactive
              ? [['other', 'Needs review', dogs.total - dogs.active - dogs.suspended - dogs.inactive]] : []),
          ]),
          spaces: spaces && distribution(spaces.total, [
            ['live', 'Live', spaces.live], ['not_live', 'Not live', spaces.not_live - spaces.drafts], ['drafts', 'Drafts', spaces.drafts],
          ]),
          money: current && previous && [
            { name: 'Commission', current: current.commission_cents, previous: previous.commission_cents },
            { name: 'Sales', current: current.sales_cents, previous: previous.sales_cents },
          ],
        },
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

/** Delivers the booked money and its monthly breakdown within one effective date and state scope. */
const nValue = value => Number(value ?? 0);
const income = async ({ year, period, from, to, state, refresh }) => {
  const today = clock.today();
  const wanted = year || Number(today.slice(0, 4));
  const range = period ? resolvePeriod({ period, from, to }, today) : {
    from: `${wanted}-01-01`, to: `${wanted + 1}-01-01`, toInclusive: `${wanted}-12-31`,
  };
  const stateSpellings = state ? STATES[state] : null;
  const key = JSON.stringify({ k: "income", period, range, state: state || null, today });
  return cached(key, async () => {
      const [rows, years] = await Promise.all([
        queries.incomeByMonth({ from: range.from, to: range.to, stateSpellings }), queries.incomeYears(),
      ]);
      const rowKey = (y, m) => String(y) + '-' + String(m).padStart(2, '0');
      const byMonth = new Map(rows.map(row => [rowKey(row.year || wanted, row.month), row]));
      const months = [], monthDates = [];
      for (let date = monthStart(range.from); date < range.to; date = addMonths(date, 1)) {
        const r = byMonth.get(date.slice(0, 7));
        months.push({ month: Number(date.slice(5, 7)), bookings: nValue(r?.bookings), commission_cents: nValue(r?.commission_cents), sales_cents: nValue(r?.sales_cents) });
        monthDates.push(date);
      }
      const totals = months.reduce(
        (acc, m) => ({ bookings: acc.bookings + m.bookings, commission_cents: acc.commission_cents + m.commission_cents, sales_cents: acc.sales_cents + m.sales_cents }),
        { bookings: 0, commission_cents: 0, sales_cents: 0 },
      );
      const peak = Math.max(...months.map(row => row.bookings));
      const dateLabel = new Intl.DateTimeFormat("en-AU", { month: "short", ...(range.from.slice(0, 4) !== range.toInclusive.slice(0, 4) ? { year: "numeric" } : {}), timeZone: "UTC" });
      const bookingTrend = months.map((row, index) => ({
        label: dateLabel.format(toDate(monthDates[index])),
        count: row.bookings,
        percent: peak ? Math.round(row.bookings * 1000 / peak) / 10 : 0,
      }));
      const chartMonths = months.map((row, index) => ({
        ...row, label: bookingTrend[index].label,
        average_cents: row.bookings ? Math.round(row.sales_cents / row.bookings) : null,
        commission_share: row.sales_cents > 0 ? Math.round(row.commission_cents * 10000 / row.sales_cents) / 100 : null,
      }));
      const currentYear = Number(today.slice(0, 4));
      const firstYear = Math.min(years.first ?? currentYear, currentYear, wanted);
      const lastYear = Math.max(years.last ?? currentYear, currentYear, wanted);
      const yearOptions = Array.from({ length: lastYear - firstYear + 1 }, (_, i) => lastYear - i);
      return { filters: { from: range.from, to: range.toInclusive, state: state || null }, filter_options: filterOptions,
        scope_label: period ? [range.from, range.toInclusive].map(key => key.split("-").reverse().join("/")).join(" – ") : String(wanted),
        chart_months: chartMonths, year_options: yearOptions, year: wanted, state: state || null, years, months, totals, booking_trend: bookingTrend, generated_at: new Date().toISOString() };
    },
    { refresh },
  );
};

const stateCodes = new Map(Object.entries(STATES).flatMap(([code, variants]) => variants.map(value => [value, code])));
const normal = value => String(value || '').trim().toLowerCase();
const placeKey = (postcode, suburb, state) => [normal(postcode), normal(suburb), stateCodes.get(normal(state)) || normal(state)].join('|');

/**
 * Extends a camera's geographic bounds with a matched public locality.
 *
 * @param {object|null} box - The current bounds.
 * @param {object} point - A locality with latitude and longitude.
 * @returns {object} The extended bounds.
 */
function extendBounds(box, { latitude, longitude }) {
  return box ? {
    south: Math.min(box.south, latitude), north: Math.max(box.north, latitude),
    west: Math.min(box.west, longitude), east: Math.max(box.east, longitude),
  } : { north: latitude, south: latitude, east: longitude, west: longitude };
}

/**
 * Groups mapped locality counts by state for the Australian overview.
 *
 * @param {object[]} points - Matched suburbs sorted by activity.
 * @returns {object[]} Counted state markers and each state's camera bounds.
 */
function mapRegions(points) {
  const regions = new Map();
  for (const point of points) {
    const code = point.state;
    let region = regions.get(code);
    if (!region) {
      region = { id: 'state:' + code, code, label: filterOptions.states.find(item => item.value === code)?.label || code, count: 0, locations: 0, bounds: null, points: [] };
      regions.set(code, region);
    }
    region.count += point.count;
    region.locations++;
    region.points.push({ id: point.id, label: point.suburb, count: point.count, latitude: point.latitude, longitude: point.longitude });
    region.bounds = extendBounds(region.bounds, point);
  }
  return [...regions.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)).map(region => ({ ...region,
    latitude: (region.bounds.north + region.bounds.south) / 2,
    longitude: (region.bounds.west + region.bounds.east) / 2,
  }));
}

/**
 * Places recorded activity at public suburb centres, retaining all unmatched counts.
 *
 * @param {object} filters - The same validated dates and state used by the dashboard summary.
 * @returns {Promise<object>} The map layers, their totals and their matched localities.
 */
async function activityMap(filters) {
  const range = resolvePeriod(filters, clock.today());
  const state = filters.state || null;
  const key = JSON.stringify(['space-localities', state]);
  const layer = await cached(key, async () => {
    const rows = await queries.activityByPlace({ stateSpellings: STATES[state] });
    const suburbs = [...new Set(rows.filter(row => !normal(row.postcode) && normal(row.state)).map(row => String(row.suburb || '').trim()).filter(Boolean))];
    const coords = await queries.postcodes([...new Set(rows.map(row => row.postcode).filter(Boolean))], suburbs);
    const centres = new Map();
    for (const c of coords) {
      const latitude = Number(c.latitude), longitude = Number(c.longitude);
      const id = placeKey(c.postcode, c.location, c.state);
      // Australian postcodes include offshore islands beyond the mainland map extent.
      if (Number.isFinite(latitude) && Number.isFinite(longitude) && latitude !== 0 && longitude !== 0 &&
          Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 && !centres.has(id)) {
        const storedName = String(c.location).trim();
        const suburb = storedName === storedName.toUpperCase()
          ? storedName.toLowerCase().replace(/(^|[\s'’-])\p{L}/gu, part => part.toUpperCase()).replace(/\b(cbd|raaf|hmas|gpo|lpo)\b/gi, part => part.toUpperCase())
          : storedName;
        centres.set(id, { id, state: stateCodes.get(normal(c.state)) || String(c.state).trim(), suburb, postcode: String(c.postcode), label: [suburb, c.state, c.postcode].filter(Boolean).join(' · '), latitude, longitude });
      }
    }
    const bySuburb = new Map();
    for (const centre of centres.values()) {
      const key = placeKey('', centre.suburb, centre.state);
      const previous = bySuburb.get(key);
      if (previous === undefined) bySuburb.set(key, centre);
      else if (previous?.id !== centre.id) bySuburb.set(key, null);
    }
    const places = new Map();
    let total = 0, missing = 0;
    for (const row of rows) {
      const key = placeKey(row.postcode, row.suburb, row.state);
      const centre = normal(row.postcode) ? centres.get(key) : bySuburb.get(key);
      const count = Number(row.spaces) || 0;
      total += count;
      if (!centre) { missing += count; continue; }
      if (!places.has(centre.id)) places.set(centre.id, { ...centre, spaces: 0 });
      places.get(centre.id).spaces += count;
    }
    const points = [...places.values()].filter(place => place.spaces > 0)
      .sort((a, b) => b.spaces - a.spaces || a.label.localeCompare(b.label))
      .map(place => ({ ...place, count: place.spaces }));
    return { key: 'spaces', label: 'Spaces', total, missing, mapped: total - missing, location_count: points.length,
      scope_label: 'Current space listings', area_label: filterOptions.states.find(item => item.value === state)?.label || 'Australia',
      points, bounds: points.reduce(extendBounds, null), regions: mapRegions(points),
      top_locations: points.slice(0, 3).map(({ id, suburb, count }) => ({ id, label: suburb, count })) };
  }, { refresh: filters.refresh });
  return { layers: [layer], filters: { period: range.period, from: range.from, to: range.toInclusive, state } };
}

module.exports = {
  cached,
  filterOptions,
  activityMap,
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
