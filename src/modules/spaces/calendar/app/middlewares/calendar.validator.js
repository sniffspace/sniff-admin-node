// The app's calendar save validation, COPIED from sniff-node src/middlewares/validator.js
// (the isoDateField rule and the block from CALENDAR_TIME_PATTERN to validateSaveCalendar),
// so the admin accepts and refuses exactly what the app does. Do not edit the copied parts -
// re-copy them; tests/space-calendar-qc.test.js compares them with the app's file.
const Joi = require("joi");
const { getBookingEndMinutes, getCalendarClosingMinutes } = require("../helpers/bookingWindow.helper");
const { siteLocalDateKey } = require("../helpers/siteClock.helper");

/* The app's response helper, as the copied validateSaveCalendar calls it. */
const responsejson = {
  error: (res, message, code = 400, type = "validation") => res.status(code).json({ success: "0", message, type, data: null }),
};

/* ---- copied: isoDateField ---- */
const isoDateField = (label, { notAfterToday = false, dateOnly = false } = {}) =>
  Joi.string()
    .trim()
    .custom((value, helpers) => {
      // BUG-2969 - a suffix is accepted only when it is a time (the app's own
      // ISO strings and "YYYY-MM-DD HH:mm"); "2026-11-20T", "...Tabc" and
      // "...T<script>" are refused instead of being carried into the queries.
      const match = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/);
      // dateOnly: the field has always refused anything but YYYY-MM-DD (Find a Space).
      if (!match || (dateOnly && match[0].length !== 10)) {
        return helpers.error('isoDate.invalid');
      }

      const [, yearValue, monthValue, dayValue] = match;
      const year = Number(yearValue);
      const month = Number(monthValue);
      const day = Number(dayValue);
      const date = new Date(Date.UTC(year, month - 1, day));

      if (
        date.getUTCFullYear() !== year ||
        date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day
      ) {
        return helpers.error('isoDate.invalid');
      }

      if (notAfterToday) {
        // BUG-1886 - the reader picks an AUSTRALIAN calendar date, so "today"
        // must be Sydney's today. With the server's own clock (UTC in
        // production) today's date is still yesterday until 10am in Sydney,
        // and a date-of-birth or vaccination date of TODAY was refused as
        // being in the future for those ten hours every morning.
        const todayKey = siteLocalDateKey();
        if (`${yearValue}-${monthValue}-${dayValue}` > todayKey) {
          return helpers.error('isoDate.future');
        }
      }

      // BUG-2969 - a time suffix ("2026-11-20T13:00:00Z", "2026-11-20 20:00") was
      // accepted and handed on untouched: the picker routes crashed on it (500)
      // and the reschedule clash check compared it as a different string from the
      // stored date, so the same slot could be double-booked. Every route now
      // receives the date it was asked for, and nothing else.
      return `${yearValue}-${monthValue}-${dayValue}`;
    })
    .messages({
      'isoDate.invalid': `${label} must be a valid date (YYYY-MM-DD)`,
      'isoDate.future': `${label} cannot be in the future`,
      'string.base': `${label} must be a valid date (YYYY-MM-DD)`,
    });

/* ---- copied: calendar block ---- */
const CALENDAR_TIME_PATTERN = /^(0?[1-9]|1[0-2]):[0-5][0-9]\s?(AM|PM)$/i;

const calendarTime = (label) =>
  Joi.string().trim().pattern(CALENDAR_TIME_PATTERN).messages({
    'string.pattern.base': `${label} must be a valid time like "8:00 AM"`,
    'string.base': `${label} must be a valid time like "8:00 AM"`,
  });

const parseCalendarTimeToMinutes = (value) => {
  const match = String(value ?? '').trim().match(/^(\d{1,2}):(\d{2})\s?(AM|PM)$/i);
  if (!match) return null;
  const hour = Number(match[1]) % 12;
  return hour * 60 + Number(match[2]) + (match[3].toUpperCase() === 'PM' ? 720 : 0);
};

// Same real-calendar-day validation as the dog dates (see isoDateField above).
const calendarIsoDate = (label) => isoDateField(label);

const calendarDayTimeMap = (label) =>
  Joi.object()
    .pattern(Joi.string().max(20), Joi.array().items(calendarTime(`${label} slot`)).max(24))
    .messages({ 'object.base': `${label} must map days to time lists` });

// Cross-field rules the app relies on for availability: every start has a matching
// end, each slot ends after it starts, and slots on the same day never overlap.
const workingHoursSchema = Joi.object({
  start_time: calendarDayTimeMap('start_time').required(),
  end_time: calendarDayTimeMap('end_time').required(),
})
  .custom((value, helpers) => {
    const startMap = value.start_time || {};
    const endMap = value.end_time || {};
    const dayNames = new Set([...Object.keys(startMap), ...Object.keys(endMap)]);

    for (const day of dayNames) {
      const starts = startMap[day] || [];
      const ends = endMap[day] || [];

      if (starts.length !== ends.length) {
        return helpers.error('workingHours.mismatch', { day });
      }

      const slots = starts
        .map((start, index) => ({
          start: parseCalendarTimeToMinutes(start),
          end: getCalendarClosingMinutes(parseCalendarTimeToMinutes(start), parseCalendarTimeToMinutes(ends[index])),
        }))
        .sort((left, right) => left.start - right.start);

      let previousEnd = -1;
      for (const slot of slots) {
        if (slot.end === null) {
          return helpers.error('workingHours.endBeforeStart', { day });
        }
        if (slot.start < previousEnd) {
          return helpers.error('workingHours.overlap', { day });
        }
        previousEnd = slot.end;
      }
    }

    return value;
  })
  .messages({
    'workingHours.mismatch': 'start_time and end_time slots must match for {{#day}}',
    'workingHours.endBeforeStart': 'End time must be after start time for {{#day}}',
    'workingHours.overlap': 'Time slots for {{#day}} cannot overlap',
    'object.base': 'working_hours must be an object with start_time and end_time',
  });

const specialWorkingHourSchema = Joi.object({
  order: Joi.number().integer().min(0),
  // BUG-2088 - same rule: an absent allday must not block a special-day save.
  allday: Joi.alternatives()
    .try(Joi.string().valid('1', '2'), Joi.number().valid(1, 2))
    .empty(Joi.valid(null, '')),
  specialdate: calendarIsoDate('specialdate').required().messages({
    'any.required': 'specialdate is required for each special working hour',
  }),
  start_date: calendarIsoDate('start_date').allow('', null),
  end_date: calendarIsoDate('end_date').allow('', null),
  start_time: calendarTime('start_time').allow('', null),
  end_time: calendarTime('end_time').allow('', null),
  mark_as_close: Joi.number().valid(0, 1).messages({
    'number.base': 'mark_as_close must be 0 or 1',
    'any.only': 'mark_as_close must be 0 or 1',
  }),
  issingleday: Joi.number().valid(0, 1).messages({
    'number.base': 'issingleday must be 0 or 1',
    'any.only': 'issingleday must be 0 or 1',
  }),
})
  .unknown(true)
  .custom((value, helpers) => {
    const startMinutes = parseCalendarTimeToMinutes(value.start_time);
    const endMinutes = parseCalendarTimeToMinutes(value.end_time);

    if (
      Number(value.mark_as_close) !== 1 &&
      startMinutes !== null &&
      endMinutes !== null &&
      getBookingEndMinutes(startMinutes, endMinutes) === null
    ) {
      return helpers.error('specialHours.endBeforeStart');
    }

    if (value.start_date && value.end_date && String(value.end_date) < String(value.start_date)) {
      return helpers.error('specialHours.endDateBeforeStart');
    }

    return value;
  })
  .messages({
    'specialHours.endBeforeStart': 'Special hours end time must be after the start time',
    'specialHours.endDateBeforeStart': 'Special hours end date must be on or after the start date',
  });

const saveCalendarSchema = Joi.object({
  space_id: Joi.number().integer().positive().required().messages({
    'any.required': 'space_id is required',
    'number.base': 'space_id must be a valid id',
    'number.positive': 'space_id must be a valid id',
    // BUG-2960 - 1.5 and 1e400 used to answer Joi's own wording
    'number.integer': 'space_id must be a valid id',
    'number.unsafe': 'space_id must be a valid id',
  }),
  first_available_date: calendarIsoDate('first_available_date').allow('', null),
  working_hours: workingHoursSchema.allow(null),
  special_date: Joi.string().trim().max(50).allow('', null),
  special_working_hours: Joi.alternatives()
    .try(Joi.array().items(specialWorkingHourSchema).max(100), Joi.valid(null))
    .messages({ 'alternatives.match': 'special_working_hours must be a list of special hours' }),
  // BUG-1429 - dates of live-site blocked rows (dtm_space_unavailable) the
  // host chose to remove; each must be a real calendar day.
  remove_live_block_dates: Joi.array().items(calendarIsoDate('remove_live_block_dates')).max(100).optional(),
}).unknown(true);

const calendarListSchema = Joi.object({
  include_booking_slots: Joi.boolean().optional(),
  selected_checkin_minutes: Joi.number().integer().min(0).max(1439).optional(),
  reschedule_duration_minutes: Joi.number().integer().min(1).max(1440).optional(),
  booking_date: Joi.when('include_booking_slots', { is: true, then: isoDateField('Booking date').required(), otherwise: Joi.any() }),
  space_id: Joi.number().integer().positive().required().messages({
    'any.required': 'space_id is required',
    'number.base': 'space_id must be a valid id',
    'number.positive': 'space_id must be a valid id',
    // BUG-2960 - 1.5 and 1e400 used to answer Joi's own wording
    'number.integer': 'space_id must be a valid id',
    'number.unsafe': 'space_id must be a valid id',
  }),
}).unknown(true);

// Legacy clients may send working_hours/special_working_hours as JSON strings;
// parse before validating so the object rules above always run.
const parseJsonBodyField = (body, field) => {
  if (body && typeof body[field] === 'string' && body[field].trim()) {
    try {
      body[field] = JSON.parse(body[field]);
    } catch (err) {
      // Leave as-is; the schema rejects it with a friendly message.
    }
  }
};

// BUG-2764 (fresh live dumps 2026-10-23, space 556) - the old admin had stored a block that names
// no day at all (`specialdate: "--31072026"`, times "1pm"/"2pm"). The app sends every stored block
// back on every save, as stored, so the strict rules below refused the WHOLE request and that host
// could never save anything - not a new block, not an opening-hours change. A block that names no
// real calendar day can never apply to any date, so it is dropped (with a warning that names it);
// an old spelling of a time ("1pm", "9.30am", "9:30am") becomes the canonical "1:00 PM" / "9:30 AM"
// - the same moment, spelled the way the rule expects. A value that already meets the rules is
// passed through byte for byte, and anything still unreadable is refused exactly as before.
const LEGACY_CALENDAR_TIME_PATTERN = /^(\d{1,2})(?:[:.]([0-5][0-9]))?\s*(AM|PM)$/i;

const isRealCalendarDayText = (value) => {
  const match = String(value ?? '').trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};

const normaliseLegacyCalendarTime = (value) => {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text || CALENDAR_TIME_PATTERN.test(text)) return value;
  const match = text.match(LEGACY_CALENDAR_TIME_PATTERN);
  if (!match) return value;
  const hour = Number(match[1]);
  if (hour < 1 || hour > 12) return value;
  return `${hour}:${match[2] || '00'} ${match[3].toUpperCase()}`;
};

const sanitiseLegacySpecialWorkingHours = (list, spaceId) => {
  if (!Array.isArray(list)) return list;

  const kept = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      kept.push(entry); // the strict rules report it
      continue;
    }

    if (!isRealCalendarDayText(entry.specialdate ?? entry.start_date ?? '')) {
      console.warn(
        `[calendar] space ${spaceId}: dropped a stored block that names no real day (specialdate ${JSON.stringify(entry.specialdate ?? null)}) - it could never apply to any date, and it was refusing every save`
      );
      continue;
    }

    const cleaned = { ...entry };
    for (const key of ['start_time', 'end_time']) {
      if (cleaned[key] !== undefined) cleaned[key] = normaliseLegacyCalendarTime(cleaned[key]);
    }
    kept.push(cleaned);
  }

  return kept;
};

exports.validateSaveCalendar = (req, res, next) => {
  req.body = req.body || {};
  parseJsonBodyField(req.body, 'working_hours');
  parseJsonBodyField(req.body, 'special_working_hours');

  if ('special_working_hours' in req.body) {
    req.body.special_working_hours = sanitiseLegacySpecialWorkingHours(req.body.special_working_hours, req.body.space_id);
  }

  const { error, value } = saveCalendarSchema.validate(req.body);
  if (error) {
    return responsejson.error(res, error.details[0].message, 400);
  }

  req.body = value;
  next();
};

module.exports = { saveCalendarSchema, sanitiseLegacySpecialWorkingHours, parseJsonBodyField, validateSaveCalendar: exports.validateSaveCalendar };
