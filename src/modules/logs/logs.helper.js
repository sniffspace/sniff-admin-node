const { toDisplayText } = require("../../helpers/storedText.helper");
const { wallText } = require("../../helpers/db-date.helper");
const { siteNow } = require("../../helpers/clock.helper");
const { identity } = require("../../services/identity.service");
const { listIdentity, listIdentityNotice } = require("../../helpers/list-identity.helper");
const { firstNamesOf, nameFor } = require("../../helpers/stored-names.helper");
const q = require("./logs.queries");
const scan = require("./logs.scan");
const subject = require("./logs.about");
const { layOut } = require("./logs.entry");
const { screenText, diagnose } = require("./logs.diagnostics");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (message, type, code = 400) => ({ status: "0", code, type, message });

const { blockPage, BLOCK } = require("./logs.cursor");
const ranked = require("./logs.ranked");
const tally = require("./logs.tally");
const { paginationView } = require("../../helpers/pagination.helper");
const todayKey = () => siteNow().slice(0, 10);

/**
 * Presents an activity row with its recorded outcome and permitted identity fields.
 *
 * @param {object} r - The stored log fields selected for this row.
 * @param {object} access - The session's reveal state and any authorised names.
 * @returns {object} The display fields shared by the list and CSV.
 */
const listRow = (r, { revealed, lookup, firstNames, about }) => {
  const kind = screenText(r.log_type).trim();
  const family = q.familyOf(kind);
  const userId = Number(r.user_id) > 0 ? Number(r.user_id) : null;
  return {
    id: Number(r.id),
    when: wallText(r.created_date) || null, // Sydney wall clock, as the old site writes it
    kind,
    family: family.key,
    family_label: family.label,
    status: q.statusOf(kind, r.description),
    summary: screenText(toDisplayText(r.description, { singleLine: true })).slice(0, 1000),
    changed: screenText(columnsOf(r.changes_in_column)),
    device: screenText(r.device).trim(),
    reference: Number(r.job_id) > 0 ? Number(r.job_id) : null,
    space_name: screenText(r.space_name).trim(),
    /* What the entry is about, by name: the screen shows this instead of the bare number and the
       stored space name, which were blank or meaningless for most entries. */
    about: about?.get(Number(r.id)) ?? subject.NONE,
    who: whoOf(userId, nameFor({ id: userId, stored: r.user_name, revealed, lookup, firstNames }), r.user_type),
  };
};

/**
 * Who wrote an entry, with the words to show when no name was stored.
 *
 * @param {number|null} id - The person's id, or null for the system.
 * @param {string} name - The name the session may see.
 * @param {string} role - The stored user type.
 * @returns {{id: number|null, name: string, label: string, role: string, href: string|null}} The person.
 */
const whoOf = (id, name, role) => ({
  id, name: screenText(name), label: screenText(name) || (id ? `User #${id}` : "The system"),
  role: screenText(role).trim(), href: id ? `/customers/${id}` : null,
});

/** The columns an entry changed: the app stores a JSON list, the old site a comma list. */
const columnsOf = (raw) => {
  const text = String(raw || "").trim();
  if (!text) return "";
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.filter(c => typeof c === "string").map((c) => c.trim()).filter(Boolean).join(", ");
  } catch {
    /* not JSON: the old site's comma list */
  }
  return text.split(",").map((c) => c.trim()).filter(Boolean).join(", ");
};

/**
 * One entry in full, by its id - the only read that touches the long text columns.
 *
 * @param {number} id - The log's id (its primary key).
 * @param {boolean} [revealed=false] - The session has entered its access code.
 * @param {number} [part=1] - Section of the stored text to read.
 * @returns {Promise<object>} The entry, or a 404 when there is no such row.
 */
const one = async (id, revealed = false, part = 1) => {
  const start = (part - 1) * q.DETAIL_CHARS + 1;
  const [[row], [newer], [older]] = await Promise.all([
    scan.read(q.oneSql(revealed, subject.HEAD_COLUMN), { id: Number(id), start, length: q.DETAIL_CHARS + 1 }),
    scan.read(q.neighbourSql(true), { id: Number(id) }),
    scan.read(q.neighbourSql(false), { id: Number(id) }),
  ]);
  if (!row) return fail("That log entry does not exist.", "not_found", 404);
  let more = false;
  const fields = {};
  for (const key of ["description", "log_type", "changes_in_column", "save_old_data", "save_new_data", "device_request"]) {
    const chars = Array.from(row["part_" + key] || "");
    if (chars.length > q.DETAIL_CHARS) { more = true; chars.pop(); }
    fields[key] = chars.join("");
  }
  if (part > 1 && !Object.values(fields).some(Boolean)) return fail("This entry has no text in that section.", "invalid_section", 400);
  const kind = screenText(row.log_type).trim();
  const userId = Number(row.user_id) > 0 ? Number(row.user_id) : null;
  const lookup = revealed && userId ? await identity.forList([userId]) : null;
  const firstNames = lookup && lookup.ok ? await firstNamesOf([userId]) : new Map();
  /* The before/after copies are JSON when the writer says so; otherwise they are shown as the text they are. */
  const asText = (value) => part > 1 || more ? String(value || "") : toDisplayText(value, { singleLine: false });
  const storedCopy = (value) => String(row.json_format || "") === "1" ? String(value || "") : asText(value);
  const about = (await subject.describe([row], (sql, values) => scan.read(sql, values))).get(Number(row.id));
  const when = wallText(row.created_date) || null;
  const day = when ? when.slice(0, 10) : null;
  const changed = screenText(columnsOf(fields.changes_in_column));
  /* The stored copies are laid out only when the whole of each one was read: half a JSON text
     cannot be read as JSON, so a very long entry is shown as stored, in its sections. */
  const whole = part === 1 && !more;
  const laid = revealed && whole
    ? layOut({ after: fields.save_new_data, before: fields.save_old_data, request: fields.device_request }, changed ? changed.split(", ") : [])
    : { call: null, sections: [], raw: [] };
  const status = laid.call ? { label: laid.call.outcome, tone: laid.call.tone } : q.statusOf(kind, row.summary_preview);
  const diagnosis = diagnose({ id: row.id, when, family: q.familyOf(kind).label, status, call: laid.call, sections: laid.sections });
  /* Use the same screened values for legacy text fields as for the structured display. */
  const copy = (key, value) => {
    if (!revealed || !value) return "";
    if (!whole) return screenText(storedCopy(value));
    const safe = laid.raw.find(item => item.key === key);
    if (!safe?.json) return screenText(storedCopy(value));
    return JSON.stringify(JSON.parse(safe.text));
  };
  const list = (params) => `/system/logs?${new URLSearchParams(params)}`;
  return ok("Site log entry", "site_log_entry", {
    id: Number(row.id),
    when,
    kind,
    title: screenText(toDisplayText(row.summary_preview, { singleLine: true })).slice(0, 160) || kind || "Log entry",
    about,
    call: laid.call,
    sections: laid.sections,
    raw: laid.raw,
    /* Why the laid-out view is missing, in words the screen shows as they are. */
    stored_notice: !revealed
      ? "What was sent, what came back and the before and after copies can hold personal details. Enter your access code to see them."
      : !whole ? "This entry is too long to lay out, so it is shown one section at a time. Sensitive text may be hidden." : null,
    neighbours: {
      newer: newer ? { id: Number(newer.id), href: `/system/logs/${Number(newer.id)}` } : null,
      older: older ? { id: Number(older.id), href: `/system/logs/${Number(older.id)}` } : null,
    },
    related: [
      userId ? { label: "Everything this person did", href: list({ user_id: userId }) } : null,
      day ? { label: `Everything on ${q.dayWords(day)}`, href: list({ day_from: day, day_to: day }) } : null,
      day && kind ? { label: "This type on the same day", href: list({ log_type: kind, day_from: day, day_to: day }) } : null,
      Number(row.job_id) > 0 ? { label: `Entries with record number ${Number(row.job_id)}`, href: list({ job_id: Number(row.job_id) }) } : null,
    ].filter(Boolean),
    full_type: screenText(fields.log_type),
    family: q.familyOf(kind).key,
    family_label: q.familyOf(kind).label,
    status,
    diagnosis,
    summary: screenText(asText(fields.description)),
    changed,
    before: copy("before", fields.save_old_data),
    after: copy("after", fields.save_new_data),
    is_json: String(row.json_format || "") === "1",
    request: copy("request", fields.device_request),
    text_page: {
      part, previous: part > 1 ? part - 1 : null, next: more ? part + 1 : null,
      label: `Text section ${part.toLocaleString("en-AU")}`,
      empty: part > 1 ? "This field ends in an earlier section." : "Nothing was recorded.",
    },
    device: screenText(row.device).trim(),
    reference: Number(row.job_id) > 0 ? Number(row.job_id) : null,
    space_name: screenText(row.space_name).trim(),
    who: {
      ...whoOf(userId, nameFor({ id: userId, stored: row.user_name, revealed, lookup, firstNames }), row.user_type),
      sign_in: revealed ? String(row.user || "").trim() : "",
    },
    ...listIdentity(revealed, lookup),
  });
};

/** Opens the same filters and snapshot for a page or a download.
 * @param {object} query - Validated filters and opaque continuation.
 * @param {string} use - Either page or export.
 * @param {number} size - The page size, bound into list cursors.
 * @returns {object} A validated selection and optional previous position.
 */
function selection(query, use, size) {
  const state = scan.decode(query.after, use);
  const day = state?.day ?? todayKey();
  const plan = scan.planFor(query);
  if (state && (state.key !== plan.key || (use === "page" && state.size !== size))) throw scan.badCursor();
  return { plan, state, day };
}

function readFailure(error) {
  if (error.type === "log_busy") return fail(error.message, error.type, 429);
  if (error.name === "SequelizeConnectionAcquireTimeoutError") {
    return fail("The database is busy. Please retry the activity log shortly.", "log_busy", 429);
  }
  if (error.type === "invalid_cursor") return fail(error.message, error.type, 400);
  if (error.type === "log_counting") return fail("The log is still being counted. Try again in a moment.", error.type, 503);
  if (q.outOfTime(error)) {
    return fail("The log read reached its time limit. Retry or choose a narrower selection.", "too_slow", 503);
  }
  throw error;
}

/* How long a page waits for the kept count. The first page has another way to answer (the walk),
   so it waits briefly; a numbered page past the first has none, so it waits longer. */
const COUNT_WAIT_MS = 300;
const COUNT_WAIT_DEEP_MS = 2000;
const stillCounting = () => Object.assign(new Error("The log is still being counted."), { type: "log_counting" });

/**
 * What the selection covers, in words, for the line above the list.
 *
 * @param {object} plan - Selection.
 * @returns {string} A phrase that completes "Showing ..."; the chosen days are added by the screen.
 */
const scopeOf = (plan) => {
  if (plan.mode === "id") return "one entry";
  const who = plan.mode === "person" ? "one person's own entries" : "every entry";
  if (!plan.win) return plan.mode === "person" ? `${who}, every day they cover` : "every entry in the log";
  const days = plan.win.days === 1 ? `on ${q.dayWords(plan.win.dayFrom)}` : `from ${q.dayWords(plan.win.dayFrom)} to ${q.dayWords(plan.win.dayTo)}`;
  return `${who} ${days}`;
};

/** Returns matching log rows, navigation and only totals established by the server.
 *
 * Three ways to a page, tried in this order, and each reads a fixed amount whatever the log holds:
 *   1. no filter beyond the days - numbered pages and a live total from the kept count (logs.tally.js);
 *   2. a selection whose own index range is small - the engine counts and orders it outright;
 *   3. anything else - the bounded walk, which hands back a position to carry on from.
 *
 * @param {object} query - Validated filters.
 * @param {object} list - Requested page, page size and sort.
 * @param {boolean} revealed - Whether names may be revealed.
 * @param {Function} closed - Request cancellation check.
 * @returns {Promise<object>} Site-log list envelope.
 */
async function page(query, list, revealed = false, closed = () => false) {
  try {
    const { plan, state, day } = selection({ ...query, sort: list.sort, order: list.order }, "page", list.perPage);
    if (state && !state.small && state.page !== list.page) throw scan.badCursor();
    let found, nav, searched = null, counting = false, readsBy = plan.mode;
    const byCount = ranked.rankable(plan);
    const view = byCount ? await tally.current(list.page > 1 && !state ? COUNT_WAIT_DEEP_MS : COUNT_WAIT_MS) : null;
    if (view) {
      /* The count is live, so a position kept from an earlier page is not needed and is ignored. */
      ({ found, nav } = await ranked.ranked(plan, list, view, closed));
    } else {
      const high = state?.high ?? await scan.highWater(closed);
      const probeLimit = plan.indexed ? scan.SNAPSHOT_IDS : Math.min(scan.SPAN_ENTRIES, scan.SNAPSHOT_IDS);
      const probe = state?.small ? scan.unpack(state.packed) : state ? null : await scan.probe(plan, probeLimit, closed);
      const base = { key: plan.key, use: "page", size: list.perPage, high, day };
      /* A selection too large to travel in the address, but whose own index range is small enough
         for the engine to count and order outright: numbered pages and an exact total, with no
         position to carry. One that is too wide - or that could not be settled in time - walks. */
      const wide = !state && !byCount && probe.length > probeLimit;
      const known = wide && plan.mode === "window" ? ranked.knownExtent(plan, await tally.current(COUNT_WAIT_MS)) : null;
      const settled = wide ? await ranked.bounded(plan, list, high, closed, known) : null;
      if (settled) {
        ({ found, nav } = settled);
      } else if (probe && probe.length <= probeLimit) {
        const all = plan.indexed ? probe.filter(row => Number(row.id) <= high) : await scan.matches(plan, probe, high, closed);
        const offset = (list.page - 1) * list.perPage;
        found = all.slice(offset, offset + list.perPage);
        const pagination = paginationView({ page: list.page, per_page: list.perPage, total: all.length, rowCount: found.length });
        const snapshot = scan.encode({ ...base, small: true, packed: scan.pack(probe) });
        nav = { total: all.length, counted: true, total_pages: pagination.total_pages, pagination, has_more: pagination.next_page !== null,
          cursor: null, snapshot, previous_cursor: null };
      } else {
        /* The walk can only be entered at its first page; a numbered page that arrives while the
           count is still being built is asked to come back rather than told its address is wrong. */
        if ((!state || state.small) && list.page !== 1) throw byCount ? stillCounting() : scan.badCursor();
        const start = state && !state.small ? state : { ...base, page: 1, count: 0 };
        const sameIndex = plan.mode === "window" ? plan.sort === "created_date" : plan.sort === "id";
        const first = sameIndex && probe?.length > BLOCK ? probe.slice(0, BLOCK + 1) : null;
        ({ found, nav, searched } = await blockPage(plan, start, closed, first));
        counting = byCount;
        readsBy = "scan";
      }
    }
    const rows = await scan.hydrate(found, closed, subject.HEAD_COLUMN);
    const people = rows.map(r => Number(r.user_id)).filter(id => id > 0);
    const [lookup, about] = await Promise.all([
      revealed && people.length ? identity.forList(people) : null,
      subject.describe(rows, (sql, values) => scan.read(sql, values, closed)),
    ]);
    const firstNames = lookup?.ok ? await firstNamesOf(people) : new Map();
    return ok("Site log", "site_log_list", {
      rows: rows.map(r => listRow(r, { revealed, lookup, firstNames, about })), ...nav, searched, selection_key: plan.key,
      page: list.page, per_page: list.perPage, reads_by: readsBy, scope: scopeOf(plan),
      counting, counting_notice: counting ? "Counting the log's entries. The total and the page numbers will appear in a moment." : null,
      window: plan.win ? { from: plan.win.dayFrom, to: plan.win.dayTo, days: plan.win.days, defaulted: false,
        label: plan.win.days === 1 ? plan.win.dayFrom : `${plan.win.dayFrom} to ${plan.win.dayTo}`, note: null } : null,
      locked: [], total_is_capped: false, key: q.FAMILIES.map(({ key, label }) => ({ key, label })).concat({key:"other", label:"Other"}), row_key: q.STATUS_KEY,
      ...listIdentity(revealed, lookup), notice: listIdentityNotice(revealed, lookup),
    });
  } catch (error) { return readFailure(error); }
}

/** Prepares a CSV selection before committing any response headers.
 * @param {object} query - The same filters as the list, plus an optional export cursor.
 * @returns {object} A validated export plan.
 */
function prepareExport(query) {
  try {
    if (query.after && query.snapshot) throw scan.badCursor();
    const snapshot = query.snapshot ? scan.decode(query.snapshot, "page") : null;
    const selected = query.after ? selection(query, "export") : { state: null, day: snapshot?.day ?? todayKey() };
    selected.plan ??= scan.planFor(query);
    if (snapshot && snapshot.key !== selected.plan.key) throw scan.badCursor();
    return ok("Export plan", "site_log_export", { ...selected, snapshot });
  }
  catch (error) { return readFailure(error); }
}

/** Counts type suggestions within at most one index slice, including for high-volume people.
 * @param {object} query - Date and person selection.
 * @param {Function} closed - Request cancellation check.
 * @returns {Promise<object>} Suggestions and an explicit scope for the counts.
 */
async function types(query, closed) {
  try {
    const plan = scan.planFor(query);
    const batch = await scan.probe(plan, scan.SPAN_ENTRIES, closed);
    const sampled = batch.length > scan.SPAN_ENTRIES;
    const ids = batch.slice(0, scan.SPAN_ENTRIES).map(r => Number(r.id));
    const rows = ids.length ? await scan.read(q.select(`log_type, COUNT(*) AS n FROM dtm_log FORCE INDEX (PRIMARY)
      WHERE id IN (:ids) AND ${plan.where} AND CHAR_LENGTH(log_type) BETWEEN 1 AND 120
      GROUP BY log_type ORDER BY n DESC, log_type ASC LIMIT ${q.TYPES_LIMIT}`), { ...plan.replacements, ids }, closed) : [];
    /* The user types those same entries carry, so that filter offers real values instead of an empty box. */
    const roles = ids.length ? await scan.read(q.select(`user_type, COUNT(*) AS n FROM dtm_log FORCE INDEX (PRIMARY)
      WHERE id IN (:ids) AND ${plan.where} AND CHAR_LENGTH(user_type) BETWEEN 1 AND 120
      GROUP BY user_type ORDER BY n DESC, user_type ASC LIMIT ${q.TYPES_LIMIT}`), { ...plan.replacements, ids }, closed) : [];
    return ok("Log types", "site_log_types", {
      user_types: roles.map(r => ({ value: r.user_type, label: `${r.user_type} (${Number(r.n).toLocaleString("en-AU")}${sampled ? " in sample" : ""})`, count: Number(r.n) })),
      rows: rows.map(r => ({ value: r.log_type, label: `${r.log_type} (${Number(r.n).toLocaleString("en-AU")}${sampled ? " in sample" : ""})`, count: Number(r.n) })),
      counts_from_sample: sampled, sample_size: ids.length,
      notice: sampled ? `Type suggestions use a sample of ${ids.length} entries. You can enter another exact type.` : null,
    });
  } catch (error) { return readFailure(error); }
}

module.exports = { page, prepareExport, listRow, one, types, columnsOf, todayKey, readFailure };
