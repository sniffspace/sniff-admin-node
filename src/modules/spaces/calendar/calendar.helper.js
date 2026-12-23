// A space's calendar, read and saved by an admin through the APP'S OWN code
// (calendar/app/, copied from sniff-node and pinned by tests/space-calendar-qc):
// the same validation, the same booking-safety rules (only blocks and weekdays
// the save CHANGES are checked against confirmed bookings - BUG-2751/2752/2766/2770),
// the same one-row-per-space write, weekday flags, first available date, the
// old site's blocked dates. The app's code is run as the HOST (the row is the
// host's), while its logs name the admin (calendar/actor.js) and nothing is sent.
const lockHelper = require("../../../helpers/lock.helper");
const { plainWords } = require("../../../middlewares/validate.middleware");
const { sequelize } = require("../../../bootstrap/database");
const actor = require("./calendar.actor");
const appCalendar = require("./app/helpers/calendar.helper");
const { saveCalendarSchema, sanitiseLegacySpecialWorkingHours, parseJsonBodyField } = require("./app/middlewares/calendar.validator");
const { refusedBlock } = require("./calendar.blockRules");
const { getOpenWeekdays } = require("./app/helpers/spaceCalendarGate.helper");
const { resolveBookingTimeZoneOffsetMinutes, localDateKey } = require("./app/services/spaceTimezone.service");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });
const BUSY = "This space is being changed right now, by the host or another admin. Try again in a moment.";

const space = async (id) => {
  const [rows] = await sequelize.query("SELECT id, space_id, userid, name, state, latitude, longitude, isdraft, isactive, is_deleted, timeperbooking, gap_between_bookings FROM dtm_spaces WHERE id = :id", { replacements: { id } });
  return rows[0] || null;
};

/** The calendar as the app shows it to the host, plus what the editor needs. */
const get = async (id) => {
  const s = await space(id);
  if (!s || s.is_deleted) return fail(404, "not_found", "That space does not exist.");
  // Never add include_booking_slots here: the copied app code then loads bookingCalendarSlots.helper and
  // businessRules.config, which are not copied into calendar/app/ (the admin calendar does not need them).
  const answer = await appCalendar.getCalendarHelper({ space_id: id });
  const row = answer.status === "1" && Array.isArray(answer.data) ? answer.data[0] : null;
  const zone = resolveBookingTimeZoneOffsetMinutes({ state: s.state, latitude: s.latitude, longitude: s.longitude }, new Date());
  const entries = row && Array.isArray(row.special_working_hours) ? row.special_working_hours : [];
  return ok("Calendar", "space_calendar", {
    space: { id: Number(s.id), space_no: s.space_id ? Number(s.space_id) : null, name: s.name || "", host_id: s.userid ? Number(s.userid) : null, isdraft: Number(s.isdraft) === 1, isactive: Number(s.isactive) === 1 },
    has_row: Boolean(row),
    working_hours: row && row.working_hours && typeof row.working_hours === "object" ? row.working_hours : { start_time: {}, end_time: {} },
    open_days: row ? getOpenWeekdays(row.working_hours || {}) : [],
    first_available_date: row ? row.first_available_date || null : null,
    /* Stored blocks exactly as stored (sent back unchanged on save), with the old site's own blocks marked. */
    blocks: entries.map((e, index) => ({ index, entry: e, from_old_site: e && e.source === "dtm_space_unavailable" })),
    bookings: row ? row.booking_list || [] : [],
    today: localDateKey(zone.offsetMinutes),
    zone: zone.timeZone || null,
  });
};

/**
 * Reads the blocks a space has stored now, with old time spellings read as the app reads them.
 *
 * @param {number} id - Space primary key.
 * @returns {Promise<object[]>} The stored blocks; empty when the space has no calendar yet.
 */
const storedBlocks = async (id) => {
  const { Calendar } = require("./app/models");
  const row = await Calendar.findOne({ where: { space_id: id }, order: [["id", "DESC"]] });
  const kept = { blocks: row ? row.special_working_hours : [] };
  parseJsonBodyField(kept, "blocks");
  return Array.isArray(kept.blocks) ? sanitiseLegacySpecialWorkingHours(kept.blocks, id) : [];
};

/** Saves the calendar: the app's validation, then the app's save, as the host, logged as the admin. */
const save = async (id, raw, admin) => {
  const s = await space(id);
  if (!s || s.is_deleted) return fail(404, "not_found", "That space does not exist.");
  if (!s.userid) return fail(409, "no_host", "This space has no host, so its calendar cannot be saved.");
  const body = { ...(raw && typeof raw === "object" ? raw : {}), space_id: id };
  /* The app's own request preparation (validateSaveCalendar): JSON fields, old blocks cleaned, then the schema. */
  parseJsonBodyField(body, "working_hours");
  parseJsonBodyField(body, "special_working_hours");
  if ("special_working_hours" in body) body.special_working_hours = sanitiseLegacySpecialWorkingHours(body.special_working_hours, id);
  const { error, value } = saveCalendarSchema.validate(body);
  if (error) return fail(400, "validation", plainWords(error.details[0]));

  const sent = Array.isArray(value.special_working_hours) ? value.special_working_hours : [];
  return lockHelper.withNamedLock(`space-lifecycle:${id}`, BUSY, () =>
    actor.runAs(admin, async () => {
      /* The stored list is read only when something in the sent one needs it to be judged. */
      const refused = refusedBlock(sent, []) && refusedBlock(sent, await storedBlocks(id));
      if (refused) return fail(400, "validation", refused, { field: "special_working_hours" });
      const result = await appCalendar.createCalendarHelper({ ...value, space_id: id, user_id: Number(s.userid) });
      if (result.status !== "1") return fail(result.code || 400, result.type || "calendar", result.message);
      return ok(result.type === "create_calendar" ? "Calendar created." : "Calendar saved.", result.type, { created: result.type === "create_calendar" });
    }),
  );
};

/** Reads the editor or one view of the calendar without loading the guest booking ledger.
 * @param {number} id - Space primary key.
 * @param {object} query - Validated view, month or block filters.
 * @param {object} draft - Optional unsaved changes for a preview.
 * @returns {Promise<object>} The selected representation or a missing-space response.
 */
async function view(id, query, draft) {
  const s = await space(id);
  if (!s || s.is_deleted) return fail(404, 'not_found', 'That space does not exist.');
  const { Calendar } = require('./app/models');
  const { getLiveBlockedDateKeys, mergeLiveBlocksIntoCalendar } = require('./app/services/spaceUnavailable.service');
  const { blockPage, weekSummary, monthGrid } = require('./calendar.presentation');
  const [row, oldDates] = await Promise.all([
    Calendar.findOne({ where: { space_id: id }, order: [['id', 'DESC']] }),
    getLiveBlockedDateKeys(id),
  ]);
  const merged = row ? mergeLiveBlocksIntoCalendar(row, oldDates) : {};
  const working_hours = merged.working_hours || { start_time: {}, end_time: {} };
  const blocks = (merged.special_working_hours || []).map((entry, index) => ({ index, entry, from_old_site: entry?.source === 'dtm_space_unavailable' }));
  const zone = resolveBookingTimeZoneOffsetMinutes(s, new Date());
  const today = localDateKey(zone.offsetMinutes);
  const first_available_date = merged.first_available_date || null;
  if (query.view === 'edit') return ok('Calendar editor', 'space_calendar_editor', { blocks, working_hours, first_available_date });
  if (query.view === 'month') {
    const counts = await require('./calendar.bookings').month(id, query.month, true);
    return ok('Month', 'space_month', { ...counts.data, grid: monthGrid(query.month, { today, working_hours, blocks, first_available_date }, counts.data.days) });
  }
  const block_page = blockPage(blocks, today, query, draft);
  if (query.view === 'blocks') return ok('Blocked dates', 'calendar_blocks', block_page);
  return ok('Calendar', 'space_calendar', { has_row: Boolean(row), working_hours, first_available_date, today, zone: zone.timeZone || null,
    current_month: today.slice(0, 7), weekly: weekSummary(working_hours), block_page,
    bookable_from: first_available_date && first_available_date > today ? String(first_available_date).slice(0, 10).split('-').reverse().join('/') : 'Now' });
}

module.exports = { get, save, view };
