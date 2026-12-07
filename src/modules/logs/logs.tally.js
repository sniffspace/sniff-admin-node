// The log's own count, kept in this process so no request ever has to count dtm_log.
//
// dtm_log is about 6 GB on live and may not be changed in any way (no index, no summary table), yet
// the list has to show an exact total and let somebody jump to any numbered page in milliseconds.
// Neither is possible by asking the table: COUNT(*) reads every entry, and a deep OFFSET reads every
// entry before it. So the count is kept HERE, as a small table of how many entries fall in each
// hour and in each block of ids, and the two questions become arithmetic:
//   - the total of any range of days is a sum over its hours;
//   - the place a numbered page starts is the hour (or id block) its first row falls in, plus a
//     skip that can never be larger than that one hour or block.
//
// How it stays exact without ever reading the whole table again:
//   - it is built once, in slices of a fixed number of index entries (idx_log_created, a covering
//     read - the stored rows are never touched), each slice its own statement with its own deadline;
//   - the log only grows, so afterwards only the NEW ids are read, by primary key;
//   - the newest ids are read again on every request until they are SETTLE_LAG_MS old, because a
//     write that was still in flight can appear late under an id that was already counted;
//   - it is rebuilt in the background every AUDIT_MS, and at once when a page ever comes back
//     shorter than the count promised, so a difference can never last.
// Nothing here is a source of truth: the rows shown are always read from dtm_log itself.
const q = require("./logs.queries");
const scan = require("./logs.scan");

/** Ids per block. A page ordered by id skips at most this many entries to reach its first row. */
const ID_BLOCK = 1024;
/** Ids read per catch-up statement, and the width of the newest part that is always read again. */
const FOLD_SPAN = q.boundedInt(process.env.LOG_TALLY_FOLD_SPAN, 4096, 16384);
/** Index entries per build statement. */
const BUILD_SLICE = q.boundedInt(process.env.LOG_TALLY_SLICE, 16384, 65536);
const BUILD_PAUSE_MS = 5;
const SETTLE_LAG_MS = 30 * 1000;
const AUDIT_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 15 * 1000;
const SUSPECT_REBUILD_MS = 5 * 60 * 1000;
const NO_DATE = ""; // the bucket of entries whose created_date is NULL; sorts before every hour, as NULL does

const HOUR = "SUBSTRING(CAST(created_date AS CHAR), 1, 13)";
const BLOCK = `id - (id % ${ID_BLOCK})`;

/** Counts of entries by hour, then by id block. */
class Cells {
  constructor() {
    this.hours = new Map();
    this.derived = null;
  }

  /**
   * Adds counted entries to one cell.
   *
   * @param {string} hour - "YYYY-MM-DD HH", or NO_DATE.
   * @param {number} block - First id of the id block.
   * @param {number} n - Entries counted.
   * @returns {void}
   */
  add(hour, block, n) {
    let blocks = this.hours.get(hour);
    if (!blocks) this.hours.set(hour, (blocks = new Map()));
    blocks.set(block, (blocks.get(block) || 0) + n);
    this.derived = null;
  }

  /**
   * Adds the rows of one counting statement.
   *
   * @param {object[]} rows - Rows of {h, b, n}.
   * @returns {Cells} This, for chaining.
   */
  addRows(rows) {
    for (const row of rows) this.add(String(row.h ?? NO_DATE), Number(row.b), Number(row.n));
    return this;
  }

  /**
   * The sorted hours and the per-hour and per-block totals, worked out once per change.
   *
   * @returns {{keys: string[], hourTotal: Map<string, number>, blockTotal: Map<number, number>}} The lookups.
   */
  lookups() {
    if (this.derived) return this.derived;
    const hourTotal = new Map(), blockTotal = new Map();
    for (const [hour, blocks] of this.hours) {
      let sum = 0;
      for (const [block, n] of blocks) {
        sum += n;
        blockTotal.set(block, (blockTotal.get(block) || 0) + n);
      }
      hourTotal.set(hour, sum);
    }
    const keys = [...this.hours.keys()].sort();
    return (this.derived = { keys, hourTotal, blockTotal });
  }
}

let clock = () => Date.now();
let tally = null;      // { settled, settledTo, fresh, marks, builtAt, version }
let working = null;    // the one refresh in flight, shared by every request that arrives meanwhile
let replacement = null; // a finished background rebuild, swapped in at the next refresh
let auditing = false;
let failedAt = 0;
let suspectedAt = 0;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** First index in a sorted array whose value is not below the target. */
const lowerBound = (sorted, target, pick = (v) => v) => {
  let low = 0, high = sorted.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (pick(sorted[mid]) < target) low = mid + 1;
    else high = mid;
  }
  return low;
};

/**
 * Counts the entries of one id range by hour and id block, reading them by primary key.
 *
 * @param {number} after - Exclusive lower id.
 * @param {number} to - Inclusive upper id; at most FOLD_SPAN above `after`.
 * @returns {Promise<object[]>} Rows of {h, b, n}.
 */
const countIds = (after, to) =>
  scan.read(q.select(`${HOUR} AS h, ${BLOCK} AS b, COUNT(*) AS n FROM dtm_log FORCE INDEX (PRIMARY)
    WHERE id > :after AND id <= :to GROUP BY h, b LIMIT :limit`), { after, to, limit: FOLD_SPAN + 1 });

/**
 * Runs one build statement, giving a slow one a smaller slice before giving up.
 *
 * @param {Function} statement - Takes the slice size and returns the read.
 * @param {{slice: number, retries: number}} pace - Shared across the build.
 * @returns {Promise<object[]>} The statement's rows.
 */
async function paced(statement, pace) {
  for (;;) {
    try {
      const rows = await statement(pace.slice);
      await pause(BUILD_PAUSE_MS);
      return rows;
    } catch (error) {
      if (!q.outOfTime(error) || pace.retries <= 0 || pace.slice <= 1024) throw error;
      pace.retries--;
      pace.slice = Math.max(1024, pace.slice >> 1);
      await pause(50);
    }
  }
}

/**
 * Counts every entry up to `base` through idx_log_created, a fixed number of index entries at a time.
 * Each slice is found first (the date a fixed number of entries further on) and then counted between
 * its two dates, so a slice never depends on how many entries a day happens to hold.
 *
 * @param {number} base - Highest id to count.
 * @returns {Promise<Cells>} The counts.
 */
async function countAll(base) {
  const cells = new Cells();
  const pace = { slice: BUILD_SLICE, retries: 6 };
  const index = "FROM dtm_log FORCE INDEX (idx_log_created)";
  const grouped = (where) => q.select(`${HOUR} AS h, ${BLOCK} AS b, COUNT(*) AS n ${index}
    WHERE ${where} AND id <= :base GROUP BY h, b LIMIT :limit`);
  const checked = (rows) => {
    if (rows.length > BUILD_SLICE) throw new Error("The log count met a slice with more groups than entries.");
    return rows;
  };

  /* Entries with no date: walked by id, because that is their order inside the index. */
  for (let after = 0; ;) {
    const [edge] = await paced((slice) => scan.read(q.select(`id ${index} WHERE created_date IS NULL AND id > :after AND id <= :base
      ORDER BY id ASC LIMIT 1 OFFSET :skip`), { after, base, skip: slice }), pace);
    const to = edge ? Number(edge.id) : base;
    cells.addRows(checked(await paced(() => scan.read(grouped("created_date IS NULL AND id > :after AND id <= :to"),
      { after, to, base, limit: BUILD_SLICE + 1 }), pace)));
    if (!edge) break;
    after = to;
  }

  /* Dated entries: from one date to the date a slice further on, oldest first. */
  let from = null, strict = false;
  for (;;) {
    const lower = from === null ? "created_date IS NOT NULL" : `created_date ${strict ? ">" : ">="} :from`;
    const [edge] = await paced((slice) => scan.read(q.select(`CAST(created_date AS CHAR) AS at ${index} WHERE ${lower}
      ORDER BY created_date ASC LIMIT 1 OFFSET :skip`), { from, skip: slice }), pace);
    /* More entries in one second than a slice holds: count that second whole, then step past it. */
    const oneSecond = Boolean(edge) && edge.at === from && !strict;
    const where = oneSecond ? "created_date = :from" : edge ? `${lower} AND created_date < :edge` : lower;
    cells.addRows(checked(await paced(() => scan.read(grouped(where), { from, edge: edge?.at, base, limit: BUILD_SLICE + 1 }), pace)));
    if (!edge) break;
    from = edge.at;
    strict = oneSecond;
  }
  return cells;
}

/**
 * Builds a count from nothing. The newest FOLD_SPAN ids are left to the per-request read, which
 * reads them again until they have settled.
 *
 * @returns {Promise<object>} A tally ready to be folded forward.
 */
async function build() {
  const high = await scan.highWater(() => false);
  const base = Math.max(0, high - FOLD_SPAN);
  const settled = base > 0 ? await countAll(base) : new Cells();
  return { settled, settledTo: base, fresh: new Cells(), marks: [], builtAt: clock(), version: 0 };
}

/**
 * Brings the count up to the newest id: ids old enough to be final join the settled part, and the
 * newest are counted afresh.
 *
 * @returns {Promise<object>} A view of the count as of the id it was folded to.
 */
async function fold() {
  const high = await scan.highWater(() => false);
  if (high < tally.settledTo) {
    /* The table now ends below what was counted: it is not the table that was counted. */
    tally = null;
    return null;
  }
  const now = clock();
  let aged = 0;
  for (const mark of tally.marks) if (mark.at <= now - SETTLE_LAG_MS) aged = Math.max(aged, mark.high);
  const target = Math.min(high, Math.max(tally.settledTo, aged, high - FOLD_SPAN));
  while (tally.settledTo < target) {
    const to = Math.min(target, tally.settledTo + FOLD_SPAN);
    const rows = await countIds(tally.settledTo, to);
    /* A view handed out earlier pairs the settled part with the newest ids as they were then; once
       the settled part moves on, that pairing would count these ids twice, so the view is retired. */
    tally.version++;
    tally.settled.addRows(rows);
    tally.settledTo = to;
  }
  tally.fresh = high > tally.settledTo ? new Cells().addRows(await countIds(tally.settledTo, high)) : new Cells();
  tally.marks = tally.marks.filter((mark) => mark.high > tally.settledTo);
  tally.marks.push({ high, at: now });
  return view(tally, high);
}

/** Starts a background rebuild; its result replaces the count at the next refresh. */
function audit() {
  if (auditing) return;
  auditing = true;
  build()
    .then((rebuilt) => { replacement = rebuilt; })
    .catch(() => { /* the count in use stays; the next refresh past AUDIT_MS tries again */ })
    .finally(() => { auditing = false; });
}

/**
 * Refreshes the count, building it first when there is none. One at a time: every request that
 * arrives while it runs shares the same answer.
 *
 * @returns {Promise<object|null>} The view, or null when the count is not available right now.
 */
function refresh() {
  if (working) return working;
  working = (async () => {
    if (replacement) {
      tally = replacement;
      replacement = null;
    }
    if (!tally) {
      if (clock() - failedAt < RETRY_MS) return null;
      tally = await build();
    } else if (clock() - tally.builtAt > AUDIT_MS) {
      tally.builtAt = clock();
      audit();
    }
    return fold();
  })()
    .catch((error) => {
      failedAt = clock();
      /* The list has its own way to answer without a count, and reports a real fault itself. */
      if (!q.outOfTime(error) && error.type !== "log_busy") console.warn("[logs] the log count could not be refreshed:", error.message);
      return null;
    })
    .finally(() => { working = null; });
  return working;
}

/**
 * The current count, waiting only so long for it.
 *
 * @param {number} [waitMs=300] - Longest wait; a count still being built answers null.
 * @returns {Promise<object|null>} The view, or null while the count is being built or is unavailable.
 */
async function current(waitMs = 300) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, waitMs, null); });
  try {
    return await Promise.race([refresh(), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Says a page came back different from what the count promised, so the count is rebuilt.
 * At most once in SUSPECT_REBUILD_MS, so a table that really is changing cannot cause a rebuild loop.
 *
 * @returns {void}
 */
function suspect() {
  if (clock() - suspectedAt < SUSPECT_REBUILD_MS) return;
  suspectedAt = clock();
  console.warn("[logs] a page did not match the log count; counting the log again.");
  tally = null;
}

/** The hour bounds of a window of days, or of everything. */
const hourRange = (win) => (win ? [`${win.dayFrom} 00`, `${win.dayTo} 23`] : [NO_DATE, "￿"]);

/**
 * A read-only view of the count as of one id.
 *
 * @param {object} t - The tally.
 * @param {number} high - The id the count reaches.
 * @returns {object} Totals and page positions.
 */
function view(t, high) {
  const { settled, fresh, version } = t;
  /* Read a view in the same turn it was handed out: a later refresh moves the settled part on. */
  const current = () => {
    if (tally !== t || t.version !== version) throw Object.assign(new Error("The log count moved on while it was being read."), { type: "log_counting" });
  };

  /**
   * Entries per hour inside a window, oldest hour first.
   *
   * @param {object|null} win - The window of days, or null for the whole log.
   * @returns {Array<[string, number]>} [hour, entries].
   */
  const hours = (win) => {
    current();
    const [low, top] = hourRange(win);
    const { keys, hourTotal } = settled.lookups();
    const out = [];
    for (let i = lowerBound(keys, low); i < keys.length && keys[i] <= top; i++) out.push([keys[i], hourTotal.get(keys[i])]);
    const known = out.length;
    for (const [hour, n] of fresh.lookups().hourTotal) {
      if (hour < low || hour > top) continue;
      const at = lowerBound(out, hour, (entry) => entry[0]);
      if (at < known && out[at][0] === hour) out[at][1] += n;
      else out.push([hour, n]);
    }
    if (out.length > known) out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return out;
  };

  /**
   * Entries per id block inside a window, lowest block first.
   *
   * @param {object|null} win - The window of days, or null for the whole log.
   * @returns {Array<[number, number]>} [first id of the block, entries].
   */
  const blocks = (win) => {
    current();
    const totals = new Map();
    const take = (cells) => {
      if (!win) {
        for (const [block, n] of cells.lookups().blockTotal) totals.set(block, (totals.get(block) || 0) + n);
        return;
      }
      const [low, top] = hourRange(win);
      const { keys } = cells.lookups();
      for (let i = lowerBound(keys, low); i < keys.length && keys[i] <= top; i++) {
        for (const [block, n] of cells.hours.get(keys[i])) totals.set(block, (totals.get(block) || 0) + n);
      }
    };
    take(settled);
    take(fresh);
    return [...totals].sort((a, b) => a[0] - b[0]);
  };

  return { high, hours, blocks, NO_DATE, ID_BLOCK };
}

/**
 * Where a page starts inside a list of counted buckets.
 *
 * @param {Array<[*, number]>} buckets - [key, entries] in ascending key order.
 * @param {boolean} descending - Whether the list is shown from the highest key down.
 * @param {number} offset - Entries before the page.
 * @returns {{at: number, skip: number}|null} The bucket's index and the entries to skip inside it, or null past the end.
 */
function locate(buckets, descending, offset) {
  let before = 0;
  for (let step = 0; step < buckets.length; step++) {
    const at = descending ? buckets.length - 1 - step : step;
    const n = buckets[at][1];
    if (before + n > offset) return { at, skip: offset - before };
    before += n;
  }
  return null;
}

/** Sums the entries of a list of buckets. */
const sum = (buckets) => buckets.reduce((total, bucket) => total + bucket[1], 0);

/**
 * Builds the count shortly after the server starts, so the first person to open the log does not wait.
 *
 * @returns {void}
 */
function warm() {
  if (process.env.NODE_ENV === "test" || process.env.LOG_TALLY_WARM === "0") return;
  setTimeout(() => { void refresh(); }, 3000).unref();
}

/** For tests: forgets the count, and optionally replaces the clock. */
function reset(options = {}) {
  tally = null;
  working = null;
  replacement = null;
  auditing = false;
  failedAt = 0;
  suspectedAt = 0;
  clock = options.now || (() => Date.now());
}

module.exports = { current, refresh, suspect, locate, sum, warm, reset, ID_BLOCK, FOLD_SPAN, BUILD_SLICE, SETTLE_LAG_MS, AUDIT_MS, NO_DATE };
