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
const { showsReal, listIdentity, listIdentityNotice } = require("../../helpers/list-identity.helper");
const { firstNamesOf, nameFor } = require("../../helpers/stored-names.helper");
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
  /* CHANGE-2820 - hidden: the main table's masked surname, and the sign-in store is not asked. After the code the
     surnames are read as a list's are (identity.forList, owner 4 Dec 2026); one still being read stays masked. An
     admin's change names the admin as kept in its metadata - a masked copy too - so the admin is read with them. */
  const metas = rows.map((r) => parse(r.metadata) || {});
  const adminOf = (r, meta) => (r.actor_role === "system" && meta.admin_name ? Number(meta.admin_id) || null : null);
  const admins = rows.map((r, i) => adminOf(r, metas[i])).filter(Boolean);
  const lookup = revealed ? await identity.forList([...rows.map((r) => r.user_id), ...admins].filter(Boolean)) : null;
  const firstNames = lookup && lookup.ok && admins.length ? await firstNamesOf(admins) : new Map();
  return {
    rows: rows.map((r, i) => {
      const shown = showsReal(revealed, lookup, r.user_id);
      const real = shown ? lookup.byId.get(Number(r.user_id)) : null;
      const meta = metas[i];
      const adminName = r.actor_role === "system" && meta.admin_name ? nameFor({ id: adminOf(r, meta), stored: meta.admin_name, revealed, lookup, firstNames }) : "";
      const name = adminName || [r.firstname, shown ? real && real.lastname : r.masked_lastname].filter(Boolean).join(" ") || (r.user_id ? `User ${r.user_id}` : "");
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
    ...listIdentity(revealed, lookup),
    notice: rows.length ? listIdentityNotice(revealed, lookup) : null,
  };
};

/**
 * The old site's entries for a space, from the site log, with who wrote each one.
 *
 * @param {object} space - The space row (id, space number, where it is).
 * @param {object} q - The validated query (page, per_page).
 * @param {boolean} [revealed=false] - The session has entered its access code: names are read as a list's are.
 * @returns {Promise<object>} The rows, has_more, identity_revealed / identity_pending and any notice.
 */
const oldSiteHistory = async (space, q, revealed) => {
  const result = await require('./spaces.logs').list(q, revealed, space);
  if (result.status !== '1') return result;
  const page = result.data;
  return { ...page, rows: page.rows.map(row => ({
    id: row.id, when: row.when, when_space_time: spaceTime(row.when, space, "sydney"), action: row.kind, action_label: row.kind || 'Site entry',
    who: row.who, summary: row.summary, changed_fields: row.changed, changes: [],
  })) };
};

const list = async (spaceId, q, revealed = false) => {
  const [found] = await sequelize.query(
    `SELECT s.id, s.space_id, s.state, s.latitude, s.longitude, u.usertimezone AS hostUserTimeZone
     FROM dtm_spaces s LEFT JOIN dtm_user u ON u.id = s.userid WHERE s.id = :spaceId`, { replacements: { spaceId } });
  const space = found[0];
  if (!space) return fail(404, "not_found", "That space does not exist.");
  const result = q.source === "old_site" ? await oldSiteHistory(space, q, revealed) : await appHistory(space, q, revealed);
  if (result.status === "0") return result;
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
