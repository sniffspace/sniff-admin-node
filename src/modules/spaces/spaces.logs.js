// Space logs (myAdmin's space_log page, owner 30 Nov 2026: "old myadmin ki tarah"): every space
// entry the site wrote to its log (dtm_log, log_type starting "space"), newest first, with the old
// page's three filters - space number, space name and day. Read-only. The name kept on each entry is a masked copy;
// after the access code the person is named in full until the window ends (owner, 4 Dec 2026), read as a list's are.
//
// Both reads share the same statement snapshot, filters and execution budget.
const { sequelize } = require("../../bootstrap/database");
const { positiveInt } = require("../../config/env");
const { toDisplayText } = require("../../helpers/storedText.helper");
const { wallText } = require("../../helpers/db-date.helper");
const { identity } = require("../../services/identity.service");
const { listIdentity, listIdentityNotice } = require("../../helpers/list-identity.helper");
const { firstNamesOf, nameFor } = require("../../helpers/stored-names.helper");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });

const TOO_SLOW = /max_execution_time|maximum statement execution time/i;
const SLOW_NOTICE =
  "The site log is too large to search this way (millions of rows). Add or change a filter - a day is the quickest - and try again.";

const hint = () => `/*+ MAX_EXECUTION_TIME(${positiveInt(process.env.LIST_QUERY_TIMEOUT_MS, 8000)}) */`;

/** The day after 'YYYY-MM-DD', as 'YYYY-MM-DD' (plain calendar arithmetic, no time zone involved). */
const nextDay = (day) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
};

/**
 * One page of the site's space log.
 *
 * @param {{page: number, per_page: number, space_no?: number, space_name?: string, date?: string}} q - The validated query.
 * @param {boolean} [revealed=false] - The session has entered its access code.
 * @returns {Promise<object>} The rows, exact matching total, identity_revealed / identity_pending and, when the read was too
 *   slow or the sign-in service could not be read, a notice.
 */
async function list(q, revealed = false, record = null) {
  const where = ["log_type LIKE 'space%'"];
  const replacements = { limit: q.per_page, offset: (q.page - 1) * q.per_page };
  if (record) {
    // Old-site entries use the published number, while the app prefixes the database row ID.
    where.push(`(job_id = :published OR (job_id = :appRef AND NOT EXISTS (
      SELECT 1 FROM dtm_spaces collision WHERE collision.space_id = :appRef AND collision.id <> :recordId
    )))`);
    replacements.published = Number(record.space_id) > 0 ? Number(record.space_id) : null;
    replacements.appRef = Number('300' + record.id);
    replacements.recordId = record.id;
  } else if (q.space_no) {
    /* The old site and the admin file a space under its number; the app files it as "300" + its row id
       (sniff-node space.helper). A typed 1099 finds both. */
    where.push("job_id IN (:spaceNo, :spaceRef)");
    replacements.spaceNo = q.space_no;
    replacements.spaceRef = Number(`300${q.space_no}`);
  }
  if (q.space_name) {
    where.push("space_name LIKE :name");
    replacements.name = `%${q.space_name.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  }
  if (q.date) {
    /* A range, not LIKE '%day%' as the old page did: the same rows, and an index on the date can be used. */
    where.push("created_date >= :from AND created_date < :to");
    replacements.from = `${q.date} 00:00:00`;
    replacements.to = `${nextDay(q.date)} 00:00:00`;
  }

  const predicate = where.join(" AND ");
  let found;
  try {
    [found] = await sequelize.query(
      `SELECT ${hint()} totals.matching_total, page_rows.*
       FROM (SELECT COUNT(*) AS matching_total FROM dtm_log WHERE ${predicate}) AS totals
       LEFT JOIN (SELECT id, user_id, user_name, user_type, log_type, description, space_name, job_id, changes_in_column, created_date, device
                  FROM dtm_log WHERE ${predicate} ORDER BY id DESC LIMIT :limit OFFSET :offset) AS page_rows ON TRUE
       ORDER BY page_rows.id DESC`,
      { replacements },
    );
  } catch (error) {
    if (!TOO_SLOW.test(String(error && error.message))) throw error;
    return { status: "0", code: 503, type: "too_slow", message: SLOW_NOTICE };
  }
  const total = Number(found[0].matching_total);
  const rows = found.filter(row => row.id !== null);
  /* The log files a space under its NUMBER; the link to the space needs its row id. */
  const numbers = [...new Set(rows.map((r) => Number(r.job_id)).filter((n) => n > 0))];
  /* The app's "300" + row id form: the row id it names, when the reference has that shape. */
  const rowIdOf = (number) => Number(/^300([1-9]\d*)$/.exec(String(number))?.[1] || 0);
  const ids = [...new Set(numbers.map(rowIdOf).filter(Boolean))];
  const idByNumber = new Map();
  const rowIds = new Set();
  if (!record && numbers.length) {
    const [spaces] = await sequelize.query(`SELECT id, space_id FROM dtm_spaces WHERE space_id IN (:numbers)${ids.length ? " OR id IN (:ids)" : ""}`, { replacements: { numbers, ids } });
    for (const s of spaces) {
      idByNumber.set(Number(s.space_id), Number(s.id));
      rowIds.add(Number(s.id));
    }
  }
  /* A space number wins; otherwise the app's reference, when that space still exists. */
  const spaceIdFor = (number) => idByNumber.get(number) ?? (rowIds.has(rowIdOf(number)) ? rowIdOf(number) : null);
  /* The columns changed: the app stores a JSON list, the old site a comma list. */
  const columnsOf = (raw) => {
    const text = String(raw || "").trim();
    if (!text) return "";
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map((c) => String(c).trim()).filter(Boolean).join(", ");
    } catch {
      /* not JSON: the old site's comma list */
    }
    return text.split(",").map((c) => c.trim()).filter(Boolean).join(", ");
  };

  /* Who wrote each entry: after the code, the people of this page are read as a list's are. */
  const people = rows.map((r) => Number(r.user_id)).filter((id) => id > 0);
  const lookup = revealed && people.length ? await identity.forList(people) : null;
  const firstNames = lookup && lookup.ok ? await firstNamesOf(people) : new Map();
  return ok("Space logs", "space_log_list", {
    rows: rows.map((r) => {
      const number = Number(r.job_id) > 0 ? Number(r.job_id) : null;
      return {
        id: Number(r.id),
        when: wallText(r.created_date) || null, // Sydney wall clock, as the old site writes it
        kind: String(r.log_type || "").trim(),
        summary: toDisplayText(r.description, { singleLine: true }).slice(0, 1000),
        changed: columnsOf(r.changes_in_column),
        device: String(r.device || "").trim(),
        who: {
          id: Number(r.user_id) > 0 ? Number(r.user_id) : null,
          name: nameFor({ id: Number(r.user_id) > 0 ? Number(r.user_id) : null, stored: r.user_name, revealed, lookup, firstNames }),
          role: String(r.user_type || "").trim(),
        },
        space: { id: record ? Number(record.id) : number ? spaceIdFor(number) : null, number, name: String(r.space_name || "").trim() },
      };
    }),
    total,
    total_is_capped: false,
    page: q.page,
    per_page: q.per_page,
    total_pages: Math.max(1, Math.ceil(total / q.per_page)),
    ...listIdentity(revealed, lookup),
    notice: rows.length ? listIdentityNotice(revealed, lookup) : null,
  });
}

module.exports = { list };
