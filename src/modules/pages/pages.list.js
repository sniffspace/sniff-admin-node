// Page manager - the list of the 21 pages: its rows, filters and sort orders. The list is the
// registry joined to one small query, so searching, filtering, sorting and paging happen here in
// node-admin (never in the browser), the same way for every answer.

const { searchWords } = require("../../helpers/search.helper");

/** The columns the list may be sorted by ("position" is the registry's own order). */
const SORTS = Object.freeze(["position", "name", "path", "group", "status", "published_date", "draft_date"]);

/* Group filter values and the group each one names. */
const GROUPS = Object.freeze({ content: "Content pages", legal: "Support and legal", site: "Site pages" });
/* A page's status, most in need of attention first: a draft waits, the app shows changed words, or the file's own words. */
const STATUS_RANK = Object.freeze({ draft: 0, live: 1, original: 2 });

/**
 * One row of the list.
 *
 * @param {{key: string, name: string, group: string, path: string}} page - The registry entry.
 * @param {number} position - Its place in the registry.
 * @param {{live?: object, draft?: object}} found - Its published and draft versions, when there are any.
 * @returns {object} The row, with its position kept for sorting (removed before it is sent).
 */
function rowOf(page, position, found) {
  const live = found.live || null;
  const draft = found.draft || null;
  const status = draft ? "draft" : live ? "live" : "original";
  // `id` is the page's number in the registry (1 to 21): the admin's tables key every row on a number.
  return { id: position + 1, key: page.key, name: page.name, group: page.group, path: page.path, status, live, draft, position };
}

/**
 * The rows that match the search and the filters.
 *
 * @param {object[]} rows - Every row.
 * @param {{search?: string, group?: string, status?: string}} query - The checked filters.
 * @returns {object[]} The matching rows, in registry order.
 */
function filterRows(rows, query = {}) {
  /* Owner, 18 Dec 2026: every word must be found, each anywhere in the name, the key or the address. */
  const words = searchWords(query.search).map((word) => word.toLowerCase());
  return rows.filter((row) => {
    if (query.group && row.group !== GROUPS[query.group]) return false;
    if (query.status === "draft" && !row.draft) return false;
    if (query.status === "live" && !row.live) return false;
    if (query.status === "original" && (row.live || row.draft)) return false;
    if (!words.every((word) => [row.name, row.key, row.path].some((value) => String(value || "").toLowerCase().includes(word)))) return false;
    return true;
  });
}

/* The value one sort column compares; null when the row has none (those always go last). */
const SORT_VALUE = {
  position: (row) => row.position,
  name: (row) => row.name.toLowerCase(),
  path: (row) => row.path.toLowerCase(),
  group: (row) => row.group.toLowerCase(),
  status: (row) => STATUS_RANK[row.status],
  published_date: (row) => (row.live && row.live.published_date) || null,
  draft_date: (row) => (row.draft && row.draft.updated_date) || null,
};

/**
 * The rows in the asked order: empty values last in both directions, and rows equal on the column
 * in registry order, so a page never moves between two answers.
 *
 * @param {object[]} rows - The rows to sort.
 * @param {{sort: string, order: string}} paging - The parsed sort.
 * @returns {object[]} A sorted copy.
 */
function sortRows(rows, { sort, order }) {
  const value = SORT_VALUE[sort] || SORT_VALUE.position;
  const way = order === "desc" ? -1 : 1;
  return [...rows].sort((a, b) => {
    const x = value(a);
    const y = value(b);
    if (x !== y) {
      if (x === null) return 1;
      if (y === null) return -1;
      return (x < y ? -1 : 1) * way;
    }
    return a.position - b.position;
  });
}

module.exports = { SORTS, GROUPS, rowOf, filterRows, sortRows };
