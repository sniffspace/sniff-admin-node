const { once } = require("node:events");
const { boundedInt } = require("./logs.queries");
const scan = require("./logs.scan");

const CHUNK = boundedInt(process.env.ADMIN_EXPORT_CHUNK, 100, 128);
const MAX_ROWS = boundedInt(process.env.LOG_EXPORT_MAX_ROWS, 100000, 100000);
const MAX_ENTRIES_SEEN = boundedInt(process.env.LOG_EXPORT_MAX_SCAN, 32768, 65536);
const MAX_DURATION_MS = 25000;

const COLUMNS = [
  ["Entry", (r) => `#${r.id}`],
  ["When (Sydney)", (r) => r.when || ""],
  ["Type", (r) => r.kind],
  ["Group", (r) => r.family_label],
  ["What happened", (r) => r.summary],
  ["Who", (r) => r.who.name],
  ["Who (ID)", (r) => (r.who.id ? String(r.who.id) : "")],
  ["User type", (r) => r.who.role],
  ["Record number", (r) => (r.reference ? `#${r.reference}` : "")],
  ["Space", (r) => r.space_name],
  ["Device", (r) => r.device],
  ["Columns changed", (r) => r.changed],
];

/** One CSV line: anything that could be read as a formula is kept as text. */
const csvLine = (values) =>
  `${values
    .map((v) => {
      const text = v === null || v === undefined ? "" : String(v);
      const safe = /^\s*[=+\-@]|^[\t\r\n]/.test(text) ? `'${text}` : text;
      return `"${safe.replace(/"/g, '""')}"`;
    })
    .join(",")}\r\n`;

/** Waits for a slow client before issuing another database read.
 * @param {object} res - Writable response.
 * @param {string} text - Encoded CSV content.
 * @param {Function} closed - Connection state.
 * @returns {Promise<void>} Resolves once the socket accepts more bytes.
 */
async function write(res, text, closed) {
  if (closed()) throw Object.assign(new Error("Download cancelled."), { type: "cancelled" });
  if (res.write(text) !== false) return;
  const abort = new AbortController();
  const stop = () => abort.abort();
  res.once("close", stop);
  const timer = setTimeout(stop, 8000);
  try {
    if (closed()) stop();
    await once(res, "drain", { signal: abort.signal });
  } finally { clearTimeout(timer); res.off("close", stop); }
}

/** Streams one masked, resumable part of the current filter selection.
 * @param {object} res - HTTP response.
 * @param {object} prepared - Validated selection and optional signed position.
 * @param {Function} shape - Converts one stored row to its masked CSV fields.
 * @param {Function} closed - Request cancellation check.
 * @returns {Promise<void>} Resolves after the last byte is accepted.
 */
async function writeExport(res, { plan, state, day, snapshot }, shape, closed) {
  if (closed()) return;
  const high = state?.high ?? snapshot?.high ?? await scan.highWater(closed);
  let cursor = state?.pos ?? null;
  let offset = state?.offset ?? 0;
  const saved = state?.packed ?? snapshot?.packed;
  const snapshotIds = Math.min(scan.SPAN_ENTRIES, scan.SNAPSHOT_IDS);
  const probe = saved !== undefined ? scan.unpack(saved) : state ? null : await scan.probe(plan, snapshotIds, closed);
  const small = probe && (saved !== undefined || probe.length <= snapshotIds) ? probe : null;
  const ordered = !small ? null : plan.indexed ? small.filter(row => Number(row.id) <= high) : await scan.matches(plan, small, high, closed);
  const deadline = Date.now() + MAX_DURATION_MS;
  let written = 0, seen = 0, started = false;
  let first = (plan.mode === "window" ? plan.sort === "created_date" : plan.sort === "id") ? probe : null;
  for (;;) {
    if (closed()) return;
    const need = Math.min(CHUNK, MAX_ROWS - written);
    let found, more;
    if (ordered) {
      found = ordered.slice(offset, offset + need);
      offset += found.length;
      more = offset < ordered.length;
    } else {
      const budget = Math.min(scan.SPAN_ENTRIES * scan.SPANS_PER_REQUEST, MAX_ENTRIES_SEEN - seen);
      const slice = await scan.walk(plan, { high, cursor, need, budget, closed, first });
      first = null;
      found = slice.found;
      cursor = slice.cursor;
      seen += slice.seen;
      more = Boolean(cursor);
    }
    const rows = await scan.hydrate(found, closed);
    if (!started) {
      await write(res, "\uFEFF", closed);
      await write(res, csvLine(COLUMNS.map(([name]) => name)), closed);
      started = true;
    }
    for (const row of rows) {
      const entry = shape(row);
      await write(res, csvLine(COLUMNS.map(([, field]) => field(entry))), closed);
    }
    written += rows.length;
    if (!more) break;
    if (written >= MAX_ROWS || seen >= MAX_ENTRIES_SEEN || Date.now() >= deadline) {
      const token = scan.encode({ use: "export", key: plan.key, day, high, part: (state?.part ?? 1) + 1, pos: cursor, offset, ...(small ? { packed: scan.pack(small) } : {}) });
      await write(res, csvLine([`Search paused after ${written.toLocaleString("en-AU")} exported entries in this file. Download the next part to continue.`]), closed);
      await write(res, csvLine(["# continuation", token]), closed);
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (!closed()) res.end();
}
module.exports = { writeExport, COLUMNS, csvLine, CHUNK, MAX_ROWS, MAX_ENTRIES_SEEN };
