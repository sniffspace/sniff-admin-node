// A space's history:
//  - "app": the app's own space log (dtm_space_logs, indexed on space_id) -
//    every create, edit, calendar change, switch on/off and delete by the host,
//    a guest, or an admin (actor "system"), with what changed field by field;
//  - "old_site": the old site's entries in the site log (dtm_log, filed under
//    the space NUMBER in job_id). dtm_log has no index on job_id, so this is
//    only read when asked for, with a time limit, never with the page.
//    Measured 2026-10-24 on 5,000,000 rows (live's size): 28-36 s without an
//    index, 1-2 ms with one; the owner chose no database change, so a space whose
//    entries are not found within the limit gets the notice below.
const { sequelize } = require("../../bootstrap/database");
const { identity } = require("../../services/identity.service");
const { toDisplayText } = require("../../helpers/storedText.helper");
const { spaceTime } = require("../../helpers/space-time.helper");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const ACTIONS = Object.freeze({
  CREATE: "Created",
  UPDATE: "Edited",
  BULK_UPDATE: "Edited",
  DELETE: "Deleted",
  ACTIVATE: "Switched on",
  DEACTIVATE: "Switched off",
  CALENDAR_UPDATE: "Calendar changed",
  REVIEW_HIDDEN: "Review hidden",
  REVIEW_SHOWN: "Review shown",
  REVIEW_EDITED: "Review edited",
  REVIEW_DELETED: "Review deleted",
});
const ROLES = Object.freeze({ host: "Host", guest: "Guest", system: "Admin" });

/* Plain words for the columns people change; anything else shows its column name. */
const LABELS = Object.freeze({
  name: "Name",
  shortdesc: "Short description",
  longdesc: "Description",
  hourrate: "Price per hour",
  additional_price: "Price per extra dog",
  no_of_dogs_allowed: "Dogs included",
  maxdogs: "Max dogs",
  timeperbooking: "Max hours per booking",
  isactive: "Switched on",
  isdraft: "Draft",
  address: "Address",
  suburb: "Suburb",
  state: "State",
  postcode: "Postcode",
  spacesize: "Size",
  spacesizeunit: "Size unit",
  fencing: "Fencing",
  fencingtype: "Fence type",
  fencingheight: "Fence height",
  dog_size: "Dog sizes",
  activities: "Activities",
  amenities: "Amenities",
  thingstoconsider: "Things to consider",
  accessinstructions: "Access instructions",
  booking_instruction: "Booking instructions",
  photourls: "Photos",
  photourls_aws: "Photos",
  photothumb: "Photo thumbnails",
  photothumb_aws: "Photo thumbnails",
  gap_between_bookings: "Gap between bookings",
  advance_booking_hours: "Advance booking hours",
  working_hours: "Opening hours",
  special_working_hours: "Special dates",
  first_available_date: "First available date",
  status: "Status",
  avg_rating: "Rating",
  total_review: "Number of reviews",
  review_id: "Review",
  rattings: "Stars",
  review_text: "Review text",
  display_anonymous: "Anonymous to guests",
  live_date: "Live since",
  sunday: "Open Sunday",
  monday: "Open Monday",
  tuesday: "Open Tuesday",
  wednesday: "Open Wednesday",
  thursday: "Open Thursday",
  friday: "Open Friday",
  saturday: "Open Saturday",
});
const SKIP = new Set(["id", "created_date", "createddate", "createdAt", "updated_date", "updated_by", "location", "location_lat", "location_lng"]);

/* Stored codes read as words: flags as Yes / No, a review's status as Shown / Hidden, prices in dollars. */
const YES_NO = new Set(["display_anonymous", "isactive", "isdraft", "contactlessentry", "propertyotherpets", "propertypeople", "sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]);
const MONEY = new Set(["hourrate", "additional_price"]);
const word = (field, value) => {
  if (value === null || value === undefined || value === "") return value;
  const text = String(value).trim();
  if (YES_NO.has(field) && (text === "1" || text === "0")) return text === "1" ? "Yes" : "No";
  if (field === "status" && (text === "1" || text === "0")) return text === "1" ? "Shown" : "Hidden";
  if (MONEY.has(field) && /^-?\d+(\.\d+)?$/.test(text)) return `$${Number(text).toFixed(2)}`;
  return value;
};

const show = (value) => {
  if (value === null || value === undefined || value === "") return "";
  const text = typeof value === "object" ? JSON.stringify(value) : toDisplayText(value, { singleLine: true });
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
};
const NUMBER = /^-?\d+(\.\d+)?$/;
/* "15.00" and 15 are the same price; a DECIMAL column reads back as text. */
const same = (a, b) => {
  if (JSON.stringify(a ?? null) === JSON.stringify(b ?? null)) return true;
  if (a === null || b === null || a === undefined || b === undefined || typeof a === "object" || typeof b === "object") return false;
  const x = String(a).trim();
  const y = String(b).trim();
  return x === y || (NUMBER.test(x) && NUMBER.test(y) && Number(x) === Number(y));
};

const parse = (value) => {
  if (value === null || value === undefined) return null;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

/** What changed, field by field, from the app's stored shapes ([{old,new}] | {new} | {old}). */
const changesOf = (raw, space) => {
  const c = parse(raw);
  if (!c) return [];
  const pair = Array.isArray(c) ? c[0] || {} : c;
  const before = pair.old && typeof pair.old === "object" ? pair.old : null;
  const after = pair.new && typeof pair.new === "object" ? pair.new : null;
  const keys = [...new Set([...Object.keys(before || {}), ...Object.keys(after || {})])].filter((k) => !SKIP.has(k));
  const out = [];
  for (const key of keys) {
    const from = before ? before[key] : undefined;
    const to = after ? after[key] : undefined;
    if (before && after && same(from, to)) continue;
    const change = { field: key, label: LABELS[key] || key, from: before ? show(word(key, from)) : null, to: after ? show(word(key, to)) : null };
    if (space && (key === "live_date" || key === "acceptWaiver")) {
      change.from_space_time = spaceTime(from, space, "sydney");
      change.to_space_time = spaceTime(to, space, "sydney");
    }
    out.push(change);
  }
  /* A create or delete stores the whole row; the list says so instead of 60 lines. */
  if (!before || !after) return out.filter((x) => (x.from || x.to) && LABELS[x.field]).slice(0, 25);
  return out;
};

const appHistory = async (space, q, revealed = false) => {
  const spaceId = space.id;
  const action = q.action ? String(q.action).toUpperCase() : null;
  const actions = action === "UPDATE" ? ["UPDATE", "BULK_UPDATE"] : [action];
  const where = `l.space_id = :spaceId ${action ? "AND l.action IN (:actions)" : ""}`;
  const [[{ n }]] = await sequelize.query(`SELECT COUNT(*) AS n FROM dtm_space_logs l WHERE ${where}`, { replacements: { spaceId, actions } });
  const [rows] = await sequelize.query(
    `SELECT l.id, l.user_id, l.actor_role, l.action, l.summary, l.changes, l.metadata, l.createdAt, u.firstname, u.lastname AS masked_lastname
     FROM dtm_space_logs l LEFT JOIN dtm_user u ON u.id = l.user_id
     WHERE ${where} ORDER BY l.id DESC LIMIT :limit OFFSET :offset`,
    { replacements: { spaceId, actions, limit: q.per_page, offset: (q.page - 1) * q.per_page } },
  );
  /* CHANGE-2820 - hidden: the main table's masked surname, and the sign-in store is not asked. */
  const lookup = revealed ? await identity.lookup(rows.map((r) => r.user_id).filter(Boolean)) : null;
  return {
    rows: rows.map((r) => {
      const real = revealed && lookup && lookup.ok ? lookup.byId.get(Number(r.user_id)) : null;
      const meta = parse(r.metadata) || {};
      const name = (r.actor_role === "system" && meta.admin_name) || [r.firstname, revealed ? real && real.lastname : r.masked_lastname].filter(Boolean).join(" ") || (r.user_id ? `User ${r.user_id}` : "");
      return {
        id: Number(r.id),
        when: r.createdAt || null, // UTC, as the app writes it
        when_space_time: spaceTime(r.createdAt, space),
        action: r.action,
        action_label: ACTIONS[r.action] || r.action,
        who: { id: r.user_id ? Number(r.user_id) : null, name, role: ROLES[r.actor_role] || r.actor_role },
        summary: toDisplayText(r.summary, { singleLine: true }),
        changes: changesOf(r.changes, space),
      };
    }),
    total: Number(n),
    notice: !revealed || lookup?.ok ? null : "Some surnames could not be loaded from the sign-in service right now.",
  };
};

const oldSiteHistory = async (space, q) => {
  if (!space.space_id) return { rows: [], total: 0, notice: "This space has no space number, so the old site never filed anything under it." };
  try {
    const [rows] = await sequelize.query(
      `SELECT /*+ MAX_EXECUTION_TIME(5000) */ id, user_id, user_name, user_type, log_type, description, created_date
       FROM dtm_log WHERE job_id = :spaceNo AND log_type LIKE 'space%'
       ORDER BY id DESC LIMIT :limit OFFSET :offset`,
      { replacements: { spaceNo: Number(space.space_id), limit: q.per_page + 1, offset: (q.page - 1) * q.per_page } },
    );
    const more = rows.length > q.per_page;
    return {
      rows: rows.slice(0, q.per_page).map((r) => ({
        id: Number(r.id),
        when: r.created_date || null, // Sydney wall clock, as the old site writes it
        when_space_time: spaceTime(r.created_date, space, "sydney"),
        action: r.log_type,
        action_label: r.log_type,
        who: { id: r.user_id ? Number(r.user_id) : null, name: r.user_name || "", role: r.user_type || "" },
        summary: toDisplayText(r.description, { singleLine: true }).slice(0, 1000),
        changes: [],
      })),
      /* No COUNT on an unindexed table: the page says whether there is a next one. */
      total: null,
      has_more: more,
      notice: null,
    };
  } catch (error) {
    if (/max_execution_time|maximum statement execution time/i.test(error.message)) {
      return { rows: [], total: null, has_more: false, notice: "The site log is too large to search by space (millions of rows and no index on the space number), so the old site’s entries cannot be shown here. The new system’s history is on the other tab." };
    }
    throw error;
  }
};

const list = async (spaceId, q, revealed = false) => {
  const [found] = await sequelize.query(
    `SELECT s.id, s.space_id, s.state, s.latitude, s.longitude, u.usertimezone AS hostUserTimeZone
     FROM dtm_spaces s LEFT JOIN dtm_user u ON u.id = s.userid WHERE s.id = :spaceId`, { replacements: { spaceId } });
  const space = found[0];
  if (!space) return fail(404, "not_found", "That space does not exist.");
  const result = q.source === "old_site" ? await oldSiteHistory(space, q) : await appHistory(space, q, revealed);
  return ok("History", "space_history", {
    source: q.source,
    ...result,
    page: q.page,
    per_page: q.per_page,
    total_pages: result.total === null ? null : Math.max(1, Math.ceil(result.total / q.per_page)),
    actions: Object.entries(ACTIONS)
      .filter(([k]) => k !== "BULK_UPDATE")
      .map(([value, label]) => ({ value, label })),
  });
};

module.exports = { list, changesOf, ACTIONS };
