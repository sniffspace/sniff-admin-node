// ---------------------------------------------------------------------------
// THE single definition of "this space has a calendar".
//
// BUG-1443 (owner-reported): a host can save a calendar with EVERY day under
// "Set your days and timings available" closed. That still writes a
// `dtm_calender` row, so the old gate — `EXISTS (SELECT 1 FROM dtm_calender)`,
// copy-pasted into 20 different queries — counted it as a configured calendar.
// The space stayed in Find a Space / the homepage feed / state + activity
// counts while being open zero hours a week, and Manage Spaces told the host
// "Edit Calendar" instead of "Set Calendar", so there was no route back to
// fixing it.
//
// A space is only listable when it has a calendar row AND at least one weekday
// is actually open. `dtm_spaces`' own 7 weekday ENUM('0','1') columns are the
// cheap form of that second half: LIVE writes them in its savecalender
// (mod_api2.php:1628-1638) and so does Node (`syncSpaceCalendarFields`), and
// live's own search already filters on them (`WHERE {weekday}='1'`), so they
// are live-maintained data, not a new-stack-only column.
//
// Verified against the real shared DB before this was written
// (`scripts/audit-all-days-closed-calendars.js`): across all 138 spaces with a
// calendar row the flag columns and the calendar's `working_hours` JSON agree
// on 138/138 rows — ZERO disagreements — and no row claims an open weekday
// without a calendar row. So the flags can be trusted as the SQL-side gate.
// ---------------------------------------------------------------------------

const WEEKDAY_COLUMNS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

const buildGateSql = (idRef, dayRef) =>
  `(EXISTS (SELECT 1 FROM dtm_calender c WHERE c.space_id = ${idRef}) AND (${WEEKDAY_COLUMNS.map(
    (day) => `${dayRef(day)} = '1'`
  ).join(" OR ")}))`;

/**
 * Raw-SQL form, for the hand-written listing/search queries: pass the table
 * alias they use (`s` everywhere today).
 */
const spaceHasUsableCalendarSql = (alias = "s") =>
  buildGateSql(`${alias}.id`, (day) => `${alias}.${day}`);

/**
 * `sequelize.literal` form, for the two `Space.findAll` gates — Sequelize
 * quotes the model name, so the column references must be quoted too.
 */
const spaceHasUsableCalendarLiteralSql = (model = "Space") =>
  buildGateSql(`\`${model}\`.\`id\``, (day) => `\`${model}\`.\`${day}\``);

// --- JS side: the SAME rule, read straight from a calendar's working_hours ---
//
// Mirrors `buildSpaceWeekdayFlags` in calendar.helper.js exactly (that function
// now delegates here), which is what writes the flag columns in the first
// place: a day counts as open only when it has BOTH a start and an end time.

const parseJsonIfNeeded = (value) => {
  if (typeof value !== "string") return value;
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

  return values.map((item) => String(item).trim()).filter((item) => item !== "");
};

const getDaySlots = (dayWiseTimes = {}, day) => {
  if (!dayWiseTimes || typeof dayWiseTimes !== "object") return [];

  const matchingKey = Object.keys(dayWiseTimes).find(
    (key) => key.toLowerCase() === day.toLowerCase()
  );

  return matchingKey ? normalizeTimeSlots(dayWiseTimes[matchingKey]) || [] : [];
};

/**
 * The weekdays a calendar's `working_hours` actually opens, lowercase, in
 * Sunday-first column order. Anything unparseable answers "none open" — the
 * safe direction: a space is hidden and its host is asked to set the calendar,
 * rather than a zero-hours space being offered to guests.
 */
const getOpenWeekdays = (workingHours) => {
  const parsed = parseJsonIfNeeded(workingHours);

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [];
  }

  const startTimes = parsed.start_time || {};
  const endTimes = parsed.end_time || {};

  return WEEKDAY_COLUMNS.filter(
    (day) =>
      getDaySlots(startTimes, day).length > 0 && getDaySlots(endTimes, day).length > 0
  );
};

/** True only when at least one weekday is open. */
const hasUsableCalendarWorkingHours = (workingHours) =>
  getOpenWeekdays(workingHours).length > 0;

/**
 * True when a list of `dtm_calender` rows contains at least one usable
 * calendar — what the app asks after `calendar-list` so its "Set Calendar" /
 * "Update & Set Calendar" prompts match this same rule.
 */
const hasUsableCalendarRow = (rows) =>
  Array.isArray(rows) &&
  rows.some((row) => hasUsableCalendarWorkingHours(row?.working_hours));

/**
 * Row form of the same gate: does an already-loaded `dtm_spaces` row open on
 * any weekday? Reads the very columns the SQL gate reads, so a detail-page
 * check and a listing check can never disagree — and costs no extra query.
 *
 * BUG-1443 follow-up (owner: "listing page still opening ... sitemap me bhi
 * iski link dikh rahi hai"): hiding a space from search is not enough when its
 * detail URL still resolves and the XML sitemap still advertises it.
 */
const spaceRowHasOpenWeekday = (space) => {
  if (!space || typeof space !== "object") return false;

  return WEEKDAY_COLUMNS.some((day) => String(space[day] ?? "") === "1");
};

module.exports = {
  WEEKDAY_COLUMNS,
  spaceRowHasOpenWeekday,
  spaceHasUsableCalendarSql,
  spaceHasUsableCalendarLiteralSql,
  getOpenWeekdays,
  hasUsableCalendarWorkingHours,
  hasUsableCalendarRow,
};
