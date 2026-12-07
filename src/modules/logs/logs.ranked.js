// Numbered pages with an exact, live total - for every selection whose size is known up front.
//
// Two kinds of selection can be numbered without ever counting dtm_log on the request:
//   RANKED  - no filter beyond the days: the count kept in logs.tally.js says how many entries
//             there are and in which hour (or id block) any page starts, so the read is one index
//             range plus a skip no longer than that one hour or block;
//   BOUNDED - any filters, but the selection's own index range (one person, or a window of days)
//             holds at most BOUNDED_ENTRIES entries: the engine can then count and order the
//             matches itself, because the most it can ever read is that fixed number of entries.
// Everything else stays with the bounded walk in logs.cursor.js.
const { paginationView } = require("../../helpers/pagination.helper");
const q = require("./logs.queries");
const scan = require("./logs.scan");
const tally = require("./logs.tally");

/** The most index entries a selection may span for the engine to count and order it outright. */
const BOUNDED_ENTRIES = q.boundedInt(process.env.LOG_BOUNDED_ENTRIES, 20000, 100000);
/** Id ranges per statement when a page ordered by id is spread over separate id blocks. */
const RANGES_PER_READ = 32;
const SLOW_MS = 30 * 1000;

/* Selections whose outright count ran out of time, so the next page does not pay for it again. */
const slow = new Map();

/**
 * The navigation every numbered page carries: the same contract as every other admin list.
 *
 * @param {object} list - Requested page and page size.
 * @param {number} total - Exact number of matching entries.
 * @param {number} shown - Rows on this page.
 * @returns {object} Total, page count and the pager's own fields.
 */
function numbered(list, total, shown) {
  const pagination = paginationView({ page: list.page, per_page: list.perPage, total, rowCount: shown });
  return { total, counted: true, total_pages: pagination.total_pages, pagination, has_more: pagination.next_page !== null,
    cursor: null, previous_cursor: null };
}

/**
 * How many entries a selection's own index range holds, never reading past a fixed number.
 *
 * @param {object} plan - Selection.
 * @param {Function} closed - Request cancellation check.
 * @returns {Promise<{index: string, entries: number}|null>} The narrowest index and its size, or null when no existing index bounds the selection.
 */
async function extent(plan, closed) {
  const ranges = [];
  if (plan.mode === "id") ranges.push(["PRIMARY", "id = :logId"]);
  if (plan.mode === "person") ranges.push(["idx_log_user", "user_id = :userId"]);
  if (plan.win && plan.mode !== "id") ranges.push(["idx_log_created", q.dateClause(plan.win)]);
  let best = null;
  for (const [index, where] of ranges) {
    const [row] = await scan.read(q.select(`COUNT(*) AS n FROM (SELECT 1 AS entry FROM dtm_log FORCE INDEX (${index}) WHERE ${where} LIMIT :limit) AS part`),
      { ...plan.replacements, limit: BOUNDED_ENTRIES + 1 }, closed);
    const entries = Number(row?.n || 0);
    if (!best || entries < best.entries) best = { index, entries };
    if (entries <= BOUNDED_ENTRIES) break;
  }
  return best;
}

/**
 * Counts and reads one page of a selection whose index range is small enough for the engine to
 * settle outright. Both statements read at most the range `extent` measured.
 *
 * @param {object} plan - Selection, whose where holds every filter.
 * @param {object} list - Requested page and page size.
 * @param {number} high - Newest id as this request began.
 * @param {Function} closed - Request cancellation check.
 * @param {{index: string, entries: number}|null} [known] - The range's size when the kept count already says it, so it is not measured again.
 * @returns {Promise<{found: object[], nav: object}|null>} The page, or null when the selection is too wide or could not be settled in time.
 */
async function bounded(plan, list, high, closed, known = null) {
  const remembered = slow.get(plan.key);
  if (remembered && Date.now() - remembered < SLOW_MS) return null;
  try {
    const range = known ?? await extent(plan, closed);
    if (!range || range.entries > BOUNDED_ENTRIES) return null;
    const from = `FROM dtm_log FORCE INDEX (${range.index}) WHERE ${plan.where} AND id <= :high`;
    const [counted] = await scan.read(q.select(`COUNT(*) AS n ${from} LIMIT 1`), { ...plan.replacements, high }, closed);
    const total = Number(counted?.n || 0);
    const skip = (list.page - 1) * list.perPage;
    const order = plan.sort === "id" ? `id ${plan.dir}` : `created_date ${plan.dir}, id ${plan.dir}`;
    const found = skip >= total ? [] : await scan.read(q.select(`id ${from} ORDER BY ${order} LIMIT :limit OFFSET :skip`),
      { ...plan.replacements, high, limit: list.perPage, skip }, closed);
    slow.delete(plan.key);
    return { found, nav: numbered(list, total, found.length) };
  } catch (error) {
    if (!q.outOfTime(error)) throw error;
    if (slow.size > 500) slow.clear();
    slow.set(plan.key, Date.now());
    return null;
  }
}

/** The dated part of a window, written for one direction of reading. */
const windowEdge = (win, descending) => {
  if (!win) return "";
  return descending ? " AND created_date >= :from" : win.inclusiveEnd ? " AND created_date <= :to" : " AND created_date < :to";
};

/**
 * Reads one page ordered by date, starting inside the hour the count places it in.
 *
 * @param {object} plan - Selection (days only).
 * @param {object} view - The count as of `view.high`.
 * @param {Array<[string, number]>} hours - Entries per hour of the selection.
 * @param {number} offset - Entries before the page.
 * @param {number} need - Rows the page must hold.
 * @param {Function} closed - Request cancellation check.
 * @returns {Promise<object[]>} Keys in display order.
 */
async function byDate(plan, view, hours, offset, need, closed) {
  const descending = plan.dir === "DESC";
  const place = tally.locate(hours, descending, offset);
  if (!place) return [];
  const hour = hours[place.at][0];
  const index = "FROM dtm_log FORCE INDEX (idx_log_created)";
  const values = { ...plan.replacements, high: view.high };
  const undated = (limit, skip) => scan.read(q.select(`id ${index} WHERE created_date IS NULL AND id <= :high
    ORDER BY id ${plan.dir} LIMIT :limit OFFSET :skip`), { high: view.high, limit, skip }, closed);
  const dated = (edge, limit, skip) => scan.read(q.select(`id ${index} WHERE ${edge === null ? "created_date IS NOT NULL"
    : `created_date ${descending ? "<=" : ">="} :edge`}${windowEdge(plan.win, descending)} AND id <= :high
    ORDER BY created_date ${plan.dir}, id ${plan.dir} LIMIT :limit OFFSET :skip`), { ...values, edge, limit, skip }, closed);

  /* Entries with no date sort before every date, so they open an ascending list and close a descending one. */
  if (hour === view.NO_DATE) {
    const found = await undated(need, place.skip);
    return found.length < need && !descending ? found.concat(await dated(null, need - found.length, 0)) : found;
  }
  const found = await dated(`${hour}${descending ? ":59:59" : ":00:00"}`, need, place.skip);
  return found.length < need && descending && !plan.win ? found.concat(await undated(need - found.length, 0)) : found;
}

/**
 * Reads one page ordered by id, from the id blocks the count says hold its rows.
 *
 * @param {object} plan - Selection (days only).
 * @param {object} view - The count as of `view.high`.
 * @param {Array<[number, number]>} blocks - Entries per id block of the selection.
 * @param {number} offset - Entries before the page.
 * @param {number} need - Rows the page must hold.
 * @param {Function} closed - Request cancellation check.
 * @returns {Promise<object[]>} Keys in display order.
 */
async function byId(plan, view, blocks, offset, need, closed) {
  const descending = plan.dir === "DESC";
  const place = tally.locate(blocks, descending, offset);
  if (!place) return [];
  /* The blocks that hold the page, in reading order; neighbours are joined into one id range. */
  const ranges = [];
  let covered = -place.skip;
  for (let at = place.at; at >= 0 && at < blocks.length && covered < need; at += descending ? -1 : 1) {
    const [start, n] = blocks[at];
    covered += n;
    const last = ranges.at(-1);
    if (last && (descending ? last[0] === start + view.ID_BLOCK : last[1] === start - 1)) {
      if (descending) last[0] = start;
      else last[1] = start + view.ID_BLOCK - 1;
    } else ranges.push([start, start + view.ID_BLOCK - 1]);
  }
  const dates = plan.win ? ` AND ${q.dateClause(plan.win)}` : "";
  const found = [];
  let skip = place.skip;
  for (let i = 0; i < ranges.length && found.length < need; i += RANGES_PER_READ) {
    const part = ranges.slice(i, i + RANGES_PER_READ);
    const values = { ...plan.replacements, high: view.high, limit: need - found.length, skip };
    const where = part.map(([low, top], n) => {
      values[`low${n}`] = low;
      values[`top${n}`] = top;
      return `id BETWEEN :low${n} AND :top${n}`;
    }).join(" OR ");
    found.push(...await scan.read(q.select(`id FROM dtm_log FORCE INDEX (PRIMARY) WHERE (${where}) AND id <= :high${dates}
      ORDER BY id ${plan.dir} LIMIT :limit OFFSET :skip`), values, closed));
    skip = 0;
  }
  return found;
}

/**
 * One numbered page of a selection that has no filter beyond its days, from the kept count.
 *
 * @param {object} plan - Selection.
 * @param {object} list - Requested page and page size.
 * @param {object} view - The count, read in the same turn it was handed out.
 * @param {Function} closed - Request cancellation check.
 * @returns {Promise<{found: object[], nav: object, total: number}>} The page and its navigation.
 */
async function ranked(plan, list, view, closed) {
  const byDay = plan.sort !== "id";
  const buckets = byDay ? view.hours(plan.win) : view.blocks(plan.win);
  const total = tally.sum(buckets);
  const offset = (list.page - 1) * list.perPage;
  const need = Math.max(0, Math.min(list.perPage, total - offset));
  const found = need ? await (byDay ? byDate : byId)(plan, view, buckets, offset, need, closed) : [];
  /* A page shorter than the count promised means the table and the count have parted company. */
  if (found.length !== need) tally.suspect();
  return { found, nav: numbered(list, total, found.length), total };
}

/**
 * Whether a selection has no filter beyond its days, so the kept count describes it exactly.
 *
 * @param {object} plan - Selection.
 * @returns {boolean} True when only days (or nothing) were chosen.
 */
const rankable = (plan) => plan.mode === "window" && !plan.filtered;

/**
 * The size of a filtered selection's own range of days, read from the kept count instead of the table.
 * This is what lets a filter over the WHOLE log be numbered while the log is still small, and costs nothing.
 *
 * @param {object} plan - Selection.
 * @param {object|null} view - The count, read in the same turn it was handed out; null while it is being built.
 * @returns {{index: string, entries: number}|null} The index to read and the entries it holds, or null when the count cannot say.
 */
const knownExtent = (plan, view) => {
  if (!view || plan.mode !== "window") return null;
  /* With no days chosen there is no range to read by date: the whole of a small log is read by its primary key. */
  return { index: plan.win ? "idx_log_created" : "PRIMARY", entries: tally.sum(view.hours(plan.win)) };
};

/** For tests: forgets which selections ran out of time. */
const reset = () => slow.clear();

module.exports = { ranked, bounded, extent, knownExtent, rankable, numbered, reset, BOUNDED_ENTRIES };
