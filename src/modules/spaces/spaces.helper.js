// Spaces: list, record and CSV export (read-only part). Status words, size
// units, dog sizes and fencing follow the app's own concepts (sniff-node
// spaceVisibility / spaceCalendarGate, sniff-react space-size / dog-size), so a
// space reads the same here as on the site. The host's real name, email and
// mobile come from the identity store - never the masked copies.
const { wallText } = require("../../helpers/db-date.helper");
const { spaceTime } = require("../../helpers/space-time.helper");
const { queries, STATUS_SQL } = require("./spaces.queries");
const { identity } = require("../../services/identity.service");
const { cleanSearch, wordsWithPeople } = require("../../helpers/search.helper");
const { showsReal, isPending, listIdentity, listIdentityNotice } = require("../../helpers/list-identity.helper");
const log = require("../../helpers/log.helper");
const { positiveInt } = require("../../config/env");
const { addDays, STATES } = require("../dashboard/dashboard.helper");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const STATUS_LABELS = Object.freeze({ live: "Live", draft: "Draft", inactive: "Switched off", no_calendar: "No opening hours" });
/* Why guests cannot find it - the app's own order and words (space.helper describeGuestVisibility). */
const STATUS_REASONS = Object.freeze({
  live: "Guests can find and book this space.",
  draft: "Still a draft: the host has not finished and published it, so guests cannot find it.",
  inactive: "Switched off, so guests cannot find it.",
  no_calendar: "Published and switched on, but guests cannot find it: there is no calendar, or every day is closed.",
});
const statusOf = (s) => {
  if (Number(s.isdraft) === 1) return "draft";
  if (Number(s.isactive) !== 1) return "inactive";
  return Number(s.has_calendar) === 1 ? "live" : "no_calendar";
};

/* sniff-react lib/space-size.ts: '1' m², '2' acres, '3' hectares, free text read for what it says, unknown = no word. */
const sizeUnit = (unit) => {
  const text = String(unit ?? "").trim();
  const lower = text.toLowerCase();
  if (!text || lower === "null" || lower === "undefined") return "";
  if (text === "1") return "Square Metre(s)";
  if (text === "2") return "Acre(s)";
  if (text === "3") return "Hectares";
  if (/hectare/i.test(text)) return "Hectares";
  if (/acre/i.test(text)) return "Acre(s)";
  if (/m2|m²|sq|square|met(er|re)/i.test(text)) return "Square Metre(s)";
  return "";
};
/* sniff-react lib/dog-size.ts bands. */
const DOG_SIZES = Object.freeze({ 1: "Small (2-7kg)", 2: "Medium (8-11kg)", 3: "Intermediate (12-27kg)", 4: "Large (28-36kg)", 5: "X-Large (37+kg)" });
const dogSizes = (value) =>
  String(value || "")
    .split(",")
    .map((x) => DOG_SIZES[x.trim()])
    .filter(Boolean);

const { storedJson, storedList, idList } = require('./spaces.stored');
const urls = value => storedList(value).filter(url => typeof url === 'string' && /^https?:\/\//i.test(url));
const timesOf = value => Array.isArray(value) ? value : typeof value === 'string' && value ? [value] : [];
const money = (v) => (v === null || v === undefined || v === "" ? null : Math.round(Number(v) * 100));

/* CHANGE-2820 - the host's real surname / email / mobile only after the access code; the main table's masked copies otherwise. */
const hostName = (s, real, revealed = true) =>
  [s.host_firstname, revealed ? real && real.lastname : s.host_masked_lastname].filter(Boolean).join(" ") || (s.userid ? `Customer ${s.userid}` : "");

const shapeBaseRow = (s, lookup, revealed = false) => {
  const real = revealed && lookup && lookup.ok ? lookup.byId.get(Number(s.userid)) : null;
  const status = statusOf(s);
  return {
    id: Number(s.id),
    space_no: s.space_id ? Number(s.space_id) : null,
    name: s.name || "",
    host_id: s.userid ? Number(s.userid) : null,
    host_name: hostName(s, real, revealed),
    host_email: revealed ? (real ? real.email : null) : s.host_masked_email || null,
    host_identity: !revealed ? "masked" : !lookup || !lookup.ok ? "unavailable" : real ? "ok" : "missing",
    suburb: s.suburb || "",
    state: s.state || "",
    postcode: s.postcode || "",
    price_cents: money(s.hourrate),
    extra_dog_cents: money(s.additional_price),
    dogs_included: s.no_of_dogs_allowed === null ? null : Number(s.no_of_dogs_allowed),
    max_dogs: s.maxdogs === null ? null : Number(s.maxdogs),
    max_hours: s.timeperbooking ? Number(s.timeperbooking) || null : null,
    status,
    status_label: STATUS_LABELS[status],
    rating: s.total_review > 0 && s.avg_rating !== null ? Number(s.avg_rating) : null,
    reviews: Number(s.total_review || 0),
    created: s.createddate || null,
    live_since: s.live_date || null,
  };
};

/**
 * Adds local display times to a space returned to the admin screen.
 * @param {object} s - The selected space and its host's time zone.
 * @param {object|null} lookup - Authorised identity lookup.
 * @param {boolean} revealed - Whether the record may show real identity details.
 * @returns {object} The space row with its original and local timestamps.
 */
const shapeRow = (s, lookup, revealed = false) => ({
  ...shapeBaseRow(s, lookup, revealed),
  created_space_time: spaceTime(s.createddate, s, "sydney"),
  live_since_space_time: spaceTime(s.live_date, s, "sydney"),
});

const toFilters = async (q, revealed = true) => {
  const filters = {
    status: q.status,
    state_spellings: q.state ? STATES[q.state] : null,
    host_id: q.host_id,
    created_from: q.created_from,
    created_to_exclusive: q.created_to ? addDays(q.created_to, 1) : undefined,
    live_from: q.live_from,
    live_to_exclusive: q.live_to ? addDays(q.live_to, 1) : undefined,
    price_min: q.price_min,
    price_max: q.price_max,
    dogs_min: q.dogs_min,
    rating_min: q.rating_min,
    has_reviews: q.has_reviews,
    search: cleanSearch(q.search),
  };
  let notice = null;
  /* CHANGE-2831 (owner 2026-10-26: "bina uske bhi proper chalna chahiye") - searching by a real email, mobile or
     surname works WITHOUT the access code; only what is SHOWN stays masked until the code (CHANGE-2820). */
  const { words, unavailable } = await wordsWithPeople(filters.search, (text) => identity.search(text, { names: true }));
  filters.words = words;
  if (unavailable) notice = "Search by the host's email, mobile or surname is not available right now - showing matches by space and host first name only.";
  return { filters, notice };
};

/**
 * One page of spaces. After the access code the hosts show real details too, until the window ends (owner,
 * 4 Dec 2026), read as a list's are (identity.forList): a host still being read - or every host, when the sign-in
 * service cannot be read - keeps the masked copies for that moment.
 *
 * @param {object} q - The validated query.
 * @param {object} paging - parseListQuery's paging.
 * @param {boolean} [revealed=false] - The session has entered its access code.
 * @returns {Promise<object>} The rows, paging, identity_revealed / identity_pending and any notice.
 */
const list = async (q, paging, revealed = false) => {
  const { filters, notice } = await toFilters(q, revealed);
  const { rows, total } = await queries.list(filters, paging);
  const lookup = revealed ? await identity.forList(rows.map((r) => r.userid).filter(Boolean)) : null;
  const row = (r) => {
    const shaped = shapeRow(r, lookup, showsReal(revealed, lookup, r.userid));
    return isPending(revealed, lookup, r.userid) ? { ...shaped, host_identity: "pending" } : shaped;
  };
  return {
    rows: rows.map(row), total, page: paging.page, perPage: paging.perPage, ...listIdentity(revealed, lookup),
    notice: [notice, rows.length ? listIdentityNotice(revealed, lookup) : null].filter(Boolean).join(" ") || null,
  };
};

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

const getOne = async (id, revealed = false) => {
  const s = await queries.one(id);
  if (!s || s.is_deleted) return fail(404, "not_found", "That space does not exist.");
  const [calendarRows, bookingRows, lookups, idLookup] = await Promise.all([queries.calendar(id), queries.bookingCounts(id), queries.lookups(), revealed ? identity.lookup([s.userid], { exact: true }) : Promise.resolve(null)]);
  const names = new Map(lookups.map((l) => [Number(l.id), l.lookupvalue]));
  const pick = (ids) => idList(ids).map((n) => names.get(n)).filter(Boolean);
  const real = revealed && idLookup && idLookup.ok ? idLookup.byId.get(Number(s.userid)) : null;

  const cal = calendarRows[0] || null;
  const hours = cal ? storedJson(cal.working_hours, {}) : {};
  const weekly = DAYS.map((day) => {
    const open = String(s[day.toLowerCase()]) === "1";
    const starts = timesOf(hours.start_time?.[day]);
    const ends = timesOf(hours.end_time?.[day]);
    return { day, open, times: open ? starts.flatMap((from, i) => typeof from === "string" && from ? [{ from, to: typeof ends[i] === "string" ? ends[i] : "" }] : []) : [] };
  });
  const byStatus = Object.fromEntries(bookingRows.map((r) => [String(r.status), Number(r.n)]));
  const photos = urls(s.photourls_aws).length ? urls(s.photourls_aws) : urls(s.photourls);
  const status = statusOf(s);

  return ok("Space", "space", {
    space: {
      ...shapeRow(s, idLookup, revealed),
      host_mobile: revealed ? (real ? real.mobile : null) : s.host_masked_mobile || null,
      host_account_type: s.host_account_type || null,
      status_reason: STATUS_REASONS[status],
      address: s.address || "",
      latitude: s.latitude === null ? null : Number(s.latitude),
      longitude: s.longitude === null ? null : Number(s.longitude),
      size: s.spacesize === null ? null : Number(s.spacesize),
      size_unit: sizeUnit(s.spacesizeunit),
      fencing: s.fencing || "",
      fence_type: s.fencingtype || "",
      fence_height: s.fencingheight ? `${s.fencingheight}ft high` : "",
      dog_sizes: dogSizes(s.dog_size),
      short_description: s.shortdesc || "",
      description: s.longdesc || "",
      access_instructions: s.accessinstructions || "",
      booking_instructions: s.booking_instruction || "",
      activities: pick(s.activities),
      amenities: pick(s.amenities),
      things_to_consider: pick(s.thingstoconsider),
      other_pets: Number(s.propertyotherpets) === 1 ? s.propertyotherpetsdetails || "Yes" : "",
      people_on_property: Number(s.propertypeople) === 1 ? s.propertypeopledetails || "Yes" : "",
      contactless_entry: Number(s.contactlessentry) === 1,
      gap_between_bookings: s.gap_between_bookings === null ? null : Number(s.gap_between_bookings),
      advance_booking_hours: s.advance_booking_hours === null ? null : Number(s.advance_booking_hours),
      youtube_link: s.youtube_link || "",
      photos,
      updated: s.updated_date || null,
      updated_space_time: spaceTime(s.updated_date, s, "sydney"),
      completed: s.completed_date || null,
    },
    calendar: {
      has_row: Boolean(cal),
      weekly,
      first_available_date: cal && cal.first_available_date ? String(cal.first_available_date).slice(0, 10) : null,
      special_dates: cal ? storedList(cal.special_working_hours) : [],
    },
    bookings: { upcoming: byStatus["1"] || 0, cancelled: byStatus["3"] || 0, completed: byStatus["4"] || 0, other: Object.entries(byStatus).filter(([k]) => !["1", "3", "4"].includes(k)).reduce((n, [, v]) => n + v, 0) },
    identity_revealed: revealed,
    notice: revealed && idLookup && !idLookup.ok ? "The host's real name and contact details could not be loaded from the sign-in service right now." : null,
  });
};

/* ---------------- CSV export ---------------- */

const csvCell = (value) => {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
};
const csvLine = (cells) => `${cells.map(csvCell).join(",")}\r\n`;
const dollars = (cents) => (cents === null ? "" : (cents / 100).toFixed(2));
const wall = wallText; // a zero / unreadable date is an empty cell, never a broken export (BUG-2806)

const CSV_COLUMNS = [
  ["Space ID", (r) => r.id],
  ["Space number", (r) => r.space_no],
  ["Space name", (r) => r.name],
  ["Status", (r) => r.status_label],
  ["Host name", (r) => r.host_name],
  ["Host email", (r) => r.host_email],
  ["Host mobile", (r) => r.host_mobile],
  ["Address", (r) => r.address],
  ["Suburb", (r) => r.suburb],
  ["State", (r) => r.state],
  ["Postcode", (r) => r.postcode],
  ["Price per hour ($)", (r) => dollars(r.price_cents)],
  ["Dogs included", (r) => r.dogs_included],
  ["Price per extra dog ($)", (r) => dollars(r.extra_dog_cents)],
  ["Max dogs", (r) => r.max_dogs],
  ["Max hours per booking", (r) => r.max_hours],
  ["Size", (r) => (r.size === null ? "" : `${r.size} ${r.size_unit}`.trim())],
  ["Rating", (r) => (r.rating === null ? "" : r.rating.toFixed(1))],
  ["Reviews", (r) => r.reviews],
  ["Created (Sydney time)", (r) => wall(r.created)],
  ["Live since (Sydney time)", (r) => wall(r.live_since)],
];

const prepareExport = async (q, revealed = false) => {
  const { filters, notice } = await toFilters(q, revealed);
  /* An export cannot show the screen's notice, so a search that could not run stops it - never a silently partial
     file. Every export is masked since 26 Nov 2026, so this now applies to all of them. */
  if (notice) return fail(503, "search_unavailable", notice);
  const total = await queries.count(filters);
  const max = positiveInt(process.env.ADMIN_EXPORT_MAX_ROWS, 100000);
  if (total === 0) return fail(404, "empty", "No spaces match these filters, so there is nothing to export.");
  if (total > max) return fail(400, "too_many_rows", `${total.toLocaleString("en-AU")} spaces match. An export can hold up to ${max.toLocaleString("en-AU")} - narrow the filters and export in parts.`);
  return ok("Ready", "export_ready", { filters, total, ascending: q.sort === "id" && q.order === "asc", revealed });
};

const writeExport = async (res, prepared, actor, isClosed) => {
  const { filters, total, ascending, revealed = false } = prepared.data;
  const chunk = positiveInt(process.env.ADMIN_EXPORT_CHUNK, 1000);
  res.write("﻿");
  res.write(csvLine(CSV_COLUMNS.map(([h]) => h)));
  let afterId = null;
  let written = 0;
  let noIdentity = false;
  while (!isClosed()) {
    const rows = await queries.exportChunk(filters, { afterId, ascending, limit: chunk });
    if (!rows.length) break;
    const lookup = revealed ? await identity.lookup(rows.map((r) => r.userid).filter(Boolean)) : null;
    if (revealed && lookup && !lookup.ok) noIdentity = true;
    for (const s of rows) {
      const real = revealed && lookup && lookup.ok ? lookup.byId.get(Number(s.userid)) : null;
      const r = { ...shapeBaseRow(s, lookup, revealed), host_mobile: revealed ? (real ? real.mobile : null) : s.host_masked_mobile || null, address: s.address || "", size: s.spacesize === null ? null : Number(s.spacesize), size_unit: sizeUnit(s.spacesizeunit) };
      res.write(csvLine(CSV_COLUMNS.map(([, get]) => get(r))));
    }
    written += rows.length;
    afterId = rows[rows.length - 1].id;
    if (rows.length < chunk) break;
  }
  if (noIdentity) res.write(csvLine(["Note: the host's email and mobile could not be loaded from the sign-in service for some rows."]));
  res.end();
  await log.writeActivity({
    user: actor.user,
    logType: "Spaces exported",
    description: `Spaces exported to CSV: ${written} of ${total} rows`,
    newData: { filters: { ...filters, words: filters.words ? filters.words.length : undefined }, rows: written },
  });
  return written;
};

module.exports = { list, getOne, toFilters, prepareExport, writeExport, statusOf, sizeUnit, dogSizes, shapeRow, STATUS_LABELS, STATUS_KEYS: Object.keys(STATUS_SQL) };
