// Each read touches a fixed number of ordered index entries or an explicit set of primary keys.
const { createHash, createHmac, timingSafeEqual } = require("node:crypto");
const { sequelize } = require("../../bootstrap/database");
const q = require("./logs.queries");
/* Measured on the real log (5 Dec 2026): a slice of 512 index entries costs about 5 ms, 2,000 about
   9 ms and 5,000 about 20 ms, against the 450 ms deadline carried by every statement. A slice of 512
   therefore reads four times the ground of the original 128 while using about a hundredth of the
   deadline, which is what keeps a page from showing a handful of rows. LOG_SCAN_SPAN raises it
   further once live timings are known; the ceiling keeps any value sane. */
const SPAN_ENTRIES = q.boundedInt(process.env.LOG_SCAN_SPAN, 512, 4096);
const SPANS_PER_REQUEST = q.boundedInt(process.env.LOG_SCAN_SPANS, 2, 3);
/* A small selection travels whole inside the signed cursor, and an export part carries its snapshot
   inside the CSV for the next part to quote back. Both have to fit a URL, so the number of ids they
   may hold is fixed here and never follows LOG_SCAN_SPAN. */
const SNAPSHOT_IDS = 512;
const DATE = "CAST(created_date AS CHAR) AS at";
const badCursor = () => Object.assign(new Error("This search position is no longer valid. Open the first page again."), { statusCode: 400, type: "invalid_cursor" });

/** Executes a bounded read unless the client has gone away.
 * @param {string} sql - A read-only statement.
 * @param {object} values - Named replacements.
 * @param {Function} closed - Returns true after disconnection.
 * @returns {Promise<object[]>} Result rows.
 */
async function read(sql, values = {}, closed = () => false) {
  if (closed()) throw Object.assign(new Error("The request was cancelled."), { type: "cancelled" });
  const pool = sequelize.connectionManager.pool;
  if (!pool.available && (pool.size >= pool.maxSize || pool.waiting > 0)) {
    throw Object.assign(new Error("The database is busy. Please retry the activity log shortly."), { type: "log_busy" });
  }
  const [rows] = await sequelize.query(sql, { replacements: values });
  return rows;
}

/** Defines the candidate index and every matching predicate for a selection.
 * @param {object} query - Validated filters and sort.
 * @returns {object} A read plan shared by list and export.
 */
function planFor(query) {
  const win = q.windowOf(query);
  const plan = q.buildWhere(query, win);
  const sort = query.sort === "id" ? "id" : "created_date";
  const dir = String(query.order).toLowerCase() === "asc" ? "ASC" : "DESC";
  const key = createHash("sha256").update(JSON.stringify([plan.where, plan.replacements, sort, dir])).digest("base64url").slice(0, 24);
  const filtered = Boolean(query.log_type || query.search || query.job_id || query.user_type);
  const indexed = !filtered && ((plan.mode === "window" && sort === "created_date") ||
    (plan.mode === "person" && !win && sort === "id") || (plan.mode === "id" && !win && !query.user_id));
  return { ...plan, win, sort, dir, key, indexed, filtered };
}

/** Signs continuation state so totals, snapshots and scan positions cannot be supplied by a client.
 * @param {object} value - State created by Node.
 * @returns {string} An opaque URL-safe cursor.
 */
function encode(value) {
  const body = Buffer.from(JSON.stringify(value)).toString("base64url");
  return body + "." + signature(body);
}
function signature(body) {
  return createHmac("sha256", process.env.ADMIN_SESSION_SECRET).update("dtm-log-v1\0" + body).digest("base64url");
}
function decode(token, use) {
  if (!token) return null;
  const [body, mac] = String(token).split(".");
  if (!body || !/^[A-Za-z0-9_-]{43}$/.test(mac || "") || !timingSafeEqual(Buffer.from(signature(body)), Buffer.from(mac))) throw badCursor();
  let value;
  try { value = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch { throw badCursor(); }
  if (value.use !== use || !Number.isSafeInteger(value.high) || value.high < 0) throw badCursor();
  return value;
}

/** Packs a small ordered selection into a signed snapshot which fits in a URL.
 * @param {object[]} rows - Candidate primary keys.
 * @returns {string} Fixed-width unsigned ids.
 */
function pack(rows) {
  const bytes = Buffer.alloc(rows.length * 4);
  rows.forEach((row, index) => bytes.writeUInt32BE(Number(row.id), index * 4));
  return bytes.toString("base64url");
}
function unpack(value) {
  const bytes = Buffer.from(value, "base64url"), rows = [];
  for (let index = 0; index < bytes.length; index += 4) rows.push({ id: bytes.readUInt32BE(index) });
  return rows;
}

/** Reads the append-only log's upper id once per search or download.
 * @param {Function} closed - Request cancellation check.
 * @returns {Promise<number>} Largest committed id visible on opening.
 */
async function highWater(closed) {
  const [row] = await read(q.select("id FROM dtm_log FORCE INDEX (PRIMARY) ORDER BY id DESC LIMIT 1"), {}, closed);
  return Number(row?.id || 0);
}

/** The one index a selection reads, so every read of it agrees.
 * @param {object} plan - Selection and sort.
 * @param {boolean} probing - Prefer the most selective existing index, to recognise a small selection.
 * @returns {object} The index to force and which condition shape it takes.
 */
function indexFor(plan, probing) {
  const person = plan.mode === "person" && (probing || plan.sort === "id");
  const direct = plan.mode === "id";
  const byDate = !direct && !person && (probing || plan.sort === "created_date");
  return { index: direct ? "PRIMARY" : person ? "idx_log_user" : byDate ? "idx_log_created" : "PRIMARY", person, direct, byDate };
}

/** Finds a fixed-size slice on the chosen index without evaluating any long-text predicate.
 * @param {object} plan - Selection and sort.
 * @param {boolean} probing - Prefer the most selective existing index to recognise small selections.
 * @param {object|null} cursor - Exclusive position.
 * @param {number} size - Maximum candidates before the one-row look-ahead.
 * @param {Function} closed - Request cancellation check.
 * @returns {Promise<object[]>} Ordered index keys.
 */
function keys(plan, probing, cursor, size, closed) {
  const { index, person, direct, byDate } = indexFor(plan, probing);
  const where = [];
  const values = { ...plan.replacements, limit: size + 1 };
  if (direct) where.push("id = :logId");
  else if (person) where.push("user_id = :userId");
  else if (byDate && plan.win) where.push(q.dateClause(plan.win));
  const cmp = plan.dir === "ASC" ? ">" : "<";
  if (cursor) {
    values.cursorId = cursor.id;
    values.cursorAt = cursor.at;
    if (!byDate) where.push(`id ${cmp} :cursorId`);
    else if (cursor.at == null) {
      where.push(`((created_date IS NULL AND id ${cmp} :cursorId)${cmp === ">" ? " OR created_date IS NOT NULL" : ""})`);
    } else {
      where.push(`(created_date ${cmp} :cursorAt OR (created_date = :cursorAt AND id ${cmp} :cursorId)${cmp === "<" && !plan.win ? " OR created_date IS NULL" : ""})`);
    }
  }
  const order = byDate ? `created_date ${plan.dir}, id ${plan.dir}` : `id ${plan.dir}`;
  return read(q.select(`id${byDate ? ", " + DATE : ""} FROM dtm_log FORCE INDEX (${index})${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY ${order} LIMIT :limit`), values, closed);
}

/** Uses a short date range as an alternative when one person's history is very large.
 * @param {object} plan - Full selection.
 * @param {number} limit - Maximum candidate count.
 * @param {Function} closed - Cancellation check.
 * @returns {Promise<object[]>} Candidate keys or a bounded overflow sentinel.
 */
async function probe(plan, limit, closed) {
  const person = await keys(plan, true, null, limit, closed);
  if (person.length <= limit || plan.mode !== "person" || !plan.win) return person;
  const dates = await keys({ ...plan, mode: "window" }, true, null, limit, closed);
  return dates.length <= limit ? dates : person;
}

/** Applies the complete predicate to a finite set of physical ids. Sorting, when needed, is bounded by those ids.
 * @param {object} plan - Selected filters and display order.
 * @param {object[]} candidates - At most one index slice.
 * @param {number} high - Snapshot upper id.
 * @param {Function} closed - Cancellation check.
 * @returns {Promise<object[]>} Matching keys in the requested total order.
 */
async function matches(plan, candidates, high, closed) {
  const ids = candidates.map(k => Number(k.id)).filter(id => id <= high);
  if (!ids.length) return [];
  const order = plan.sort === "id" ? `id ${plan.dir}` : `created_date ${plan.dir}, id ${plan.dir}`;
  return read(q.select(`id, ${DATE} FROM dtm_log FORCE INDEX (PRIMARY) WHERE id IN (:ids) AND ${plan.where} ORDER BY ${order} LIMIT :limit`),
    { ...plan.replacements, ids, limit: ids.length }, closed);
}

/** Hydrates only the records actually returned on a page or in a CSV chunk.
 * @param {object[]} found - Matching keys in display order.
 * @param {Function} closed - Request cancellation check.
 * @returns {Promise<object[]>} Ordered display rows.
 */
async function hydrate(found, closed, extra = "") {
  if (!found.length) return [];
  const ids = found.map(r => Number(r.id));
  const rows = await read(q.select(`${q.LIST_COLUMNS}${extra ? `, ${extra}` : ""} FROM dtm_log FORCE INDEX (PRIMARY) WHERE id IN (:ids) LIMIT :limit`), { ids, limit: ids.length }, closed);
  const byId = new Map(rows.map(r => [Number(r.id), r]));
  return ids.map(id => byId.get(id)).filter(Boolean);
}

const position = row => ({ id: Number(row.id), at: row.at ?? null });

/** Walks ordered index slices until a page fills, the range ends or the read budget runs out.
 * @param {object} plan - Data selection.
 * @param {object} options - Snapshot, cursor, result and work limits.
 * @returns {Promise<object>} Matches, consumed candidate count and exclusive continuation.
 */
async function walk(plan, { high, cursor = null, need, budget = SPAN_ENTRIES * SPANS_PER_REQUEST, closed, first }) {
  const found = [];
  let seen = 0;
  while (seen < budget) {
    const size = Math.min(SPAN_ENTRIES, budget - seen);
    const batch = first || await keys(plan, false, cursor, size, closed);
    first = null;
    const candidates = batch.slice(0, size);
    if (!candidates.length) return { found, seen, cursor: null };
    /* An indexed selection is its index range: every entry read is a match, so the stored rows are
       not read a second time just to agree with it (a whole-log export used to re-read each one). */
    const matching = plan.indexed ? candidates.filter(k => Number(k.id) <= high) : await matches(plan, candidates, high, closed);
    const remaining = need - found.length;
    if (matching.length >= remaining) {
      found.push(...matching.slice(0, remaining));
      const last = found[found.length - 1];
      const used = candidates.findIndex(k => Number(k.id) === Number(last.id)) + 1;
      return { found, seen: seen + used, cursor: used < batch.length ? position(last) : null };
    }
    found.push(...matching);
    seen += candidates.length;
    if (batch.length <= size) return { found, seen, cursor: null };
    cursor = position(candidates[candidates.length - 1]);
  }
  return { found, seen, cursor };
}

module.exports = { read, planFor, pack, unpack, keys, probe, matches, hydrate, walk, highWater, encode, decode, badCursor, SPAN_ENTRIES, SPANS_PER_REQUEST, SNAPSHOT_IDS };
