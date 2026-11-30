// Space logs (myAdmin's space_log page, owner 30 Nov 2026: "old myadmin ki tarah"): every space
// entry the site wrote to its log (dtm_log, log_type starting "space"), newest first, with the old
// page's three filters - space number, space name and day. Read-only.
//
// dtm_log holds millions of rows on live and has no index on the space number, so:
//  - it is never counted (a count reads the whole table); one extra row says whether a next page exists;
//  - every read carries a time limit, and a search that cannot finish answers with a plain notice.
const { sequelize } = require("../../bootstrap/database");
const { positiveInt } = require("../../config/env");
const { toDisplayText } = require("../../helpers/storedText.helper");
const { wallText } = require("../../helpers/db-date.helper");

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
 * @returns {Promise<object>} The rows, a capped total and, when the read was too slow, a notice.
 */
async function list(q) {
  const where = ["log_type LIKE 'space%'"];
  const replacements = { limit: q.per_page + 1, offset: (q.page - 1) * q.per_page };
  if (q.space_no) {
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

  let found;
  try {
    [found] = await sequelize.query(
      `SELECT ${hint()} id, user_id, user_name, user_type, log_type, description, space_name, job_id, changes_in_column, created_date, device
       FROM dtm_log WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT :limit OFFSET :offset`,
      { replacements },
    );
  } catch (error) {
    if (!TOO_SLOW.test(String(error && error.message))) throw error;
    return ok("Space logs", "space_log_list", { rows: [], total: 0, total_is_capped: false, page: q.page, per_page: q.per_page, total_pages: q.page, notice: SLOW_NOTICE });
  }

  const more = found.length > q.per_page;
  const rows = found.slice(0, q.per_page);

  /* The log files a space under its NUMBER; the link to the space needs its row id. */
  const numbers = [...new Set(rows.map((r) => Number(r.job_id)).filter((n) => n > 0))];
  /* The app's "300" + row id form: the row id it names, when the reference has that shape. */
  const rowIdOf = (number) => Number(/^300([1-9]\d*)$/.exec(String(number))?.[1] || 0);
  const ids = [...new Set(numbers.map(rowIdOf).filter(Boolean))];
  const idByNumber = new Map();
  const rowIds = new Set();
  if (numbers.length) {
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

  const shown = (q.page - 1) * q.per_page + rows.length;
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
        who: { id: Number(r.user_id) > 0 ? Number(r.user_id) : null, name: String(r.user_name || "").trim(), role: String(r.user_type || "").trim() },
        space: { id: number ? spaceIdFor(number) : null, number, name: String(r.space_name || "").trim() },
      };
    }),
    /* Not a count: the rows reached so far. total_is_capped tells the screen to show it as "25+". */
    total: shown,
    total_is_capped: more,
    page: q.page,
    per_page: q.per_page,
    total_pages: q.page + (more ? 1 : 0),
    notice: null,
  });
}

module.exports = { list };
