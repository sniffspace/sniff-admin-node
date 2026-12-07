const { PER_PAGE_OPTIONS } = require("../../helpers/pagination.helper");
const scan = require("./logs.scan");
const BLOCK = scan.SPAN_ENTRIES * Math.min(2, scan.SPANS_PER_REQUEST);
/** The entries an indexed block reads, kept small because every one of them travels in the cursor. */
const INDEXED_BLOCK = 256;
/** The matches a cursor may carry. Beyond this the block is read again instead of travelling. */
const CARRY_IDS = 256;

/** Reads the adjacent index block in either direction and restores the requested display order.
 * @param {object} plan - Validated selection.
 * @param {object} state - Signed edge, direction, upper id and cumulative matches.
 * @param {Function} closed - Request cancellation check.
 * @param {object[]|null} first - Already probed keys when they cover the entire block.
 * @returns {Promise<object>} Fixed block, ordered matching ids and exact page offsets.
 */
async function readBlock(plan, state, closed, first) {
  const back = state.move === "back";
  const ordered = back ? { ...plan, dir: plan.dir === "ASC" ? "DESC" : "ASC" } : plan;
  /* An indexed selection matches every entry it reads and the block travels whole inside the signed
     cursor, so its block stays small; the wider slice is spent where matches are sparse and the
     cursor stays short. Measured 5 Dec 2026: an unfiltered seven-week window carries a 2,228
     character cursor at this block size, a filtered search 963. */
  const span = plan.indexed ? Math.min(BLOCK, INDEXED_BLOCK) : BLOCK;
  // When every indexed key is a match, a read boundary should also be a full page boundary.
  const limit = plan.indexed && state.size <= span ? span - (span % state.size) : span;
  const batch = first || await scan.keys(ordered, false, state.edge, limit, closed);
  const keys = batch.slice(0, limit);
  if (back) keys.reverse();
  const matched = [];
  for (let i = 0; i < keys.length; i += scan.SPAN_ENTRIES) {
    const part = keys.slice(i, i + scan.SPAN_ENTRIES);
    matched.push(...(plan.indexed ? part.filter(k => Number(k.id) <= state.high) : await scan.matches(plan, part, state.high, closed)));
  }
  const pages = Math.max(1, Math.ceil(matched.length / state.size));
  const position = k => k && ({ id: Number(k.id), at: k.at ?? null });
  return {
    packed: scan.pack(matched), first: position(keys[0]), last: position(keys.at(-1)), seen: keys.length,
    before: back ? batch.length > limit && state.page >= pages + 1 : Boolean(state.edge),
    after: back ? true : batch.length > limit,
    page: state.blockPage ?? (back ? Math.max(1, state.page - pages + 1) : state.page),
    count: back ? state.count - matched.length : state.count,
  };
}

/** Builds signed Previous and Next destinations without OFFSET, including after a refresh or a shared link.
 * @param {object} plan - Read selection.
 * @param {object} state - Signed search state and current page.
 * @param {Function} closed - Request cancellation check.
 * @param {object[]|null} first - Reusable ordered probe.
 * @returns {Promise<object>} Display keys and server-owned navigation.
 */
async function blockPage(plan, state, closed, first) {
  const block = state.block ?? await readBlock(plan, state, closed, first);
  const keys = scan.unpack(block.packed);
  const pages = Math.max(1, Math.ceil(keys.length / state.size));
  const lastPage = block.page + pages - 1;
  const offset = (state.page - block.page) * state.size;
  const found = keys.slice(offset, offset + state.size);
  const begin = block.count + offset;
  const end = begin + found.length;
  const total = !block.after ? block.count + keys.length : state.total ?? null;
  const totalPages = !block.after ? lastPage : state.totalPages ?? null;
  const { key, day, high, size, page } = state;
  const base = { use: "page", key, day, high, size, total, totalPages };
  const token = (p, extras) => scan.encode({ ...base, page: p, ...extras });
  /* The block travels inside the cursor so the rest of its pages need no second read. A selection
     that matches most of the log would make that cursor too long for a URL, so past CARRY_IDS the
     cursor carries where the block STARTED instead and the next page reads the same block again -
     a few milliseconds, and the cursor stays the same length whatever LOG_SCAN_SPAN is set to. */
  const within = keys.length <= CARRY_IDS ? { block }
    : { move: state.move ?? "forward", edge: state.edge ?? null, count: state.count ?? 0, blockPage: block.page };
  const prev = page > block.page ? token(page - 1, within) :
    block.before ? token(page - 1, { move: "back", edge: block.first, count: block.count }) : null;
  const next = page < lastPage ? token(page + 1, within) :
    block.after ? token(page + 1, { move: "forward", edge: block.last, count: block.count + keys.length }) : null;
  const format = n => n.toLocaleString("en-AU");
  const summary = found.length ? `Showing ${format(begin + 1)}–${format(end)}${total == null ? " matches" : " of " + format(total)}`
    : total === 0 ? "0 records" : "No matches in this part of the search";
  const pagelabel = totalPages == null ? `Page ${format(page)}` : `Page ${format(page)} of ${format(totalPages)}`;
  return { found, nav: {
    pagination: { page, per_page: size, total_pages: totalPages, from: found.length ? begin + 1 : 0, to: found.length ? end : 0,
      summary, pages: page === 1 ? [1] : page === 2 ? [1, 2] : [1, null, page], per_page_options: PER_PAGE_OPTIONS,
      previous_page: prev ? page - 1 : null, next_page: next ? page + 1 : null, page_label: pagelabel, compact_label: format(page) },
    cursor: next, previous_cursor: prev, first_cursor: token(1, {count:0}), total, total_pages: totalPages,
    counted: total !== null, has_more: Boolean(next),
  }, searched: { entries_seen: block.seen, complete: total !== null,
    message: total !== null ? "The complete selection has been counted." : `Checked ${format(block.seen)} index entries in this part. The full count is available when the search reaches the end.` } };
}

module.exports = { blockPage, BLOCK };
