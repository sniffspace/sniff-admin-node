// Sydney wall-clock date bounds and the shared predicates for all site-log reads.
const { positiveInt } = require("../../config/env");
const boundedInt = (value, fallback, ceiling) => Math.min(ceiling, positiveInt(value, fallback));
const QUERY_MS = boundedInt(process.env.LOG_SCAN_TIMEOUT_MS, 450, 750);
const TYPES_LIMIT = 60;
const SORTS = Object.freeze({ created_date: "created_date", id: "id" });
const LIST_COLUMNS = `id, user_id, user_name, user_type, job_id, device, space_name, LEFT(changes_in_column, 1200) AS changes_in_column,
    LEFT(log_type, 120) AS log_type, LEFT(description, 400) AS description, created_date`;

/** Applies an engine-enforced deadline to one SELECT without changing a pooled session.
 * @param {string} body - Trusted SELECT body with bound values.
 * @param {number} [ms] - The deadline in milliseconds.
 * @returns {string} Read-only statement for MySQL or MariaDB.
 */
const select = (body, ms = QUERY_MS) => `/*M!100101 SET STATEMENT max_statement_time=${(ms / 1000).toFixed(3)} FOR */ SELECT /*+ MAX_EXECUTION_TIME(${ms}) */ ${body}`;

/** Whether a failed read was cut off by its own deadline rather than by anything wrong with it.
 * Only the engine's own two wordings count. Every statement here carries the words
 * MAX_EXECUTION_TIME in its text, so an error that merely QUOTES the statement (a syntax error
 * does) used to be read as "ran out of time" and answered as a retryable 503 instead of surfacing.
 * @param {Error} error - The error a read threw.
 * @returns {boolean} True when the engine stopped the statement at its time limit.
 */
const outOfTime = (error) => {
  const cause = error.original || error.parent || error;
  return [1969, 3024].includes(Number(cause.errno)) ||
    /maximum statement execution time exceeded|max_statement_time exceeded/i.test(String(cause.message));
};

/**
 * The families the log types fall into, in the order they are tested. The first
 * match decides the row's colour and its plain-English label on the screen.
 * "api:" comes first on purpose: those rows are the app's own call trace, not an
 * event somebody caused.
 */
const FAMILIES = Object.freeze([
  { key: "api", label: "API call", test: /^api[:_\s-]/i },
  { key: "problem", label: "Problem", test: /error|fail|exception|denied|invalid|unauthorised|unauthorized/i },
  { key: "sign_in", label: "Sign-in", test: /log\s?in|sign\s?in|log\s?out|sign\s?out|otp|password|token/i },
  { key: "payment", label: "Payment", test: /payment|transaction|payout|refund|invoice|stripe|paypal|wallet|gift|coupon|discount/i },
  { key: "booking", label: "Booking", test: /booking|reschedul|cancel|check[\s_-]?in/i },
  { key: "space", label: "Space", test: /space|calender|calendar|listing/i },
  { key: "dog", label: "Dog", test: /dog|vaccin/i },
  { key: "person", label: "Person", test: /user|customer|host|guest|profile|address|bank|card/i },
]);

/**
 * The family of one log type, for the row colour and the key beneath the list.
 *
 * @param {string|null} logType - The log's own type text.
 * @returns {{key: string, label: string}} The family; "other" when nothing matches.
 */
const familyOf = (logType) => {
  const text = String(logType || "").trim();
  if (!text) return { key: "other", label: "Other" };
  const found = FAMILIES.find((f) => f.test.test(text));
  return found ? { key: found.key, label: found.label } : { key: "other", label: "Other" };
};

const STATUS_KEY = Object.freeze([
  { tone: "success", label: "Completed" }, { tone: "warning", label: "Needs action" },
  { tone: "danger", label: "Failed or blocked" }, { tone: "info", label: "Draft" },
  { tone: "neutral", label: "Recorded" }, { tone: "violet", label: "Unclassified" },
]);

/** Assigns the displayed outcome from recorded event wording, including the API writer's fallback messages.
 * @param {string} kind - Stored event type.
 * @param {string} summary - Short stored description.
 * @returns {object} A labelled outcome shared by the row, detail and key.
 */
function statusOf(kind, summary) {
  const event = String(kind || "").replace(/[_-]/g, " ").trim();
  const api = /^api[: ]/i.test(event);
  const text = api ? "" : event;
  const message = String(summary || "").trim();
  if (/\b(error|failed|failure|declined|denied|blocked|invalid|exception|unauthorised|unauthorized)\b/i.test(text)
      || /^(The request could not be completed|Something went wrong on the server)\.?$/i.test(message)) return STATUS_KEY[2];
  if (/\b(pending|awaiting|overdue|expired|required)\b/i.test(text)) return STATUS_KEY[1];
  if (/\bdraft\b/i.test(text)) return STATUS_KEY[3];
  if (/\b(completed|captured|paid|approved|verified|created|updated|saved|successful|refunded)\b/i.test(text)
      || /^Request completed successfully\.?$/i.test(message)) return STATUS_KEY[0];
  return familyOf(kind).key !== "other" ? STATUS_KEY[4] : STATUS_KEY[5];
}

/** Whole days between two day keys, start inclusive and end exclusive. */
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);

/**
 * Resolves the chosen days into Sydney dates, including the database's last representable day.
 * No days chosen means no window at all: the list then shows the whole log, newest first, which
 * is what somebody opening the screen expects to see (owner, 7 Dec 2026 - it used to open on
 * today only, and an empty day looked like an empty log).
 *
 * @param {object} q - The validated query (from, to).
 * @returns {{from: string, to: string, days: number, dayFrom: string, dayTo: string, defaulted: boolean}|null} The window, or null when no days were chosen.
 */
const windowOf = (q) => {
  if (!q.from && !q.to) return null;
  const defaulted = false;
  const dayFrom = q.from || q.to;
  const dayTo = q.to || q.from;
  const next = new Date(`${dayTo}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const inclusiveEnd = dayTo === "9999-12-31";
  const toExclusive = inclusiveEnd ? null : next.toISOString().slice(0, 10);
  return {
    dayFrom,
    dayTo,
    from: `${dayFrom} 00:00:00`,
    to: inclusiveEnd ? "9999-12-31 23:59:59.999999" : `${toExclusive} 00:00:00`,
    inclusiveEnd,
    days: daysBetween(dayFrom, dayTo) + 1,
    defaulted,
  };
};

const dateClause = win => win.inclusiveEnd ? "created_date >= :from AND created_date <= :to" : "created_date >= :from AND created_date < :to";

/** Builds the same intersection for the list, the type picker and every CSV part.
 * @param {object} q - Validated filters.
 * @param {object|null} win - Half-open Sydney date range.
 * @returns {object} Bound predicates and the narrowest candidate index.
 */
function buildWhere(q, win) {
  const parts = [], replacements = {};
  for (const [key, column, param] of [
    ["log_id", "id", "logId"], ["user_id", "user_id", "userId"], ["job_id", "job_id", "jobId"],
    ["log_type", "log_type", "logType"], ["user_type", "user_type", "userType"],
  ]) {
    if (q[key] == null || q[key] === "") continue;
    /* Keep numeric keys and date ranges directly indexable. Only text predicates are folded. */
    parts.push(key === "log_type" || key === "user_type"
      ? `LOWER(${column}) = LOWER(:${param})` : `${column} = :${param}`);
    replacements[param] = q[key];
  }
  if (win) {
    parts.push(dateClause(win));
    Object.assign(replacements, { from: win.from, to: win.to });
  }
  /* Every word typed has to be found, in any of the places a person would look: what happened, the
     type, who did it and the space it names. A word that is a number (with or without a leading #)
     also finds the entry, the record and the person carrying that number, so "#1099" and
     "cancelled ubed" both mean what they say. */
  searchTerms(q.search).forEach((term, i) => {
    const text = `search${i || ""}`;
    const fields = ["description", "log_type", "user_name", "space_name"].map((column) => `LOWER(${column}) LIKE LOWER(:${text}) ESCAPE '!'`);
    replacements[text] = `%${term.replace(/[!%_]/g, "!$&")}%`;
    const number = /^#?([1-9]\d{0,9})$/.exec(term);
    if (number && Number(number[1]) <= 2147483647) {
      const exact = `searchNo${i || ""}`;
      replacements[exact] = Number(number[1]);
      fields.push(`id = :${exact}`, `job_id = :${exact}`, `user_id = :${exact}`);
    }
    parts.push(`(${fields.join(" OR ")})`);
  });
  return { where: parts.join(" AND ") || "1 = 1", replacements, mode: q.log_id ? "id" : q.user_id ? "person" : "window" };
}

/** The words of a search, at most five: a longer search keeps its first four and the rest as one phrase.
 * @param {string} [search] - What was typed.
 * @returns {string[]} The separate words to look for.
 */
function searchTerms(search) {
  const words = String(search || "").trim().split(/\s+/).filter(Boolean);
  return words.length > 5 ? [...words.slice(0, 4), words.slice(4).join(" ")] : words;
}

const DETAIL_CHARS = 65536;

/** Reads only displayable detail fields for the current access level and bounds large payloads.
 * @param {boolean} revealed - Whether the admin may read the stored before/after and request.
 * @returns {string} A single primary-key lookup.
 */
const oneSql = (revealed, extra = "") => {
  const raw = revealed ? ["save_old_data", "save_new_data", "device_request"] : [];
  const projected = ["description", "log_type", "changes_in_column", ...raw].map(col => `SUBSTRING(${col}, :start, :length) AS part_${col}`);
  return select(`id, user_id, user_name, user_type, job_id, device, LEFT(log_type, 120) AS log_type, LEFT(description, 400) AS summary_preview,
    json_format, space_name, created_date, ${revealed ? "user," : ""} ${projected.join(", ")}${extra ? `, ${extra}` : ""}
    FROM dtm_log FORCE INDEX (PRIMARY) WHERE id = :id LIMIT 1`);
};

/** The entry written just before or just after another: one step along the primary key.
 * @param {boolean} newer - True for the next entry written, false for the one before.
 * @returns {string} A single primary-key range read of one row.
 */
const neighbourSql = (newer) => select(`id FROM dtm_log FORCE INDEX (PRIMARY) WHERE id ${newer ? ">" : "<"} :id ORDER BY id ${newer ? "ASC" : "DESC"} LIMIT 1`);

/** A Sydney day key as a person reads it, e.g. "7 Dec 2026". */
const dayWords = (day) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

module.exports = { select, outOfTime, boundedInt, LIST_COLUMNS, TYPES_LIMIT, SORTS, FAMILIES, familyOf, statusOf, STATUS_KEY, windowOf, dateClause, buildWhere, searchTerms, oneSql, neighbourSql, dayWords, DETAIL_CHARS };
