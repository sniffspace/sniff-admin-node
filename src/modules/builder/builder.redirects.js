// Page builder P2.1e (10 December 2026), design sections 13.3 and D15: old addresses that forward to a page or to
// another address (dtm_page_redirect). sniff-node reads a redirect the moment it is stored (P2.3a, builderPage
// service): it is tried when no page is at the address asked for, and followed one step. There is no draft, so
// every change here is live at once and needs builder.publish.
// What is kept true, so a visitor is never sent nowhere, twice or round for ever:
//   - the old address is one sniff-node can match (checked by the validator) and is used once: a redirect in the
//     bin keeps it reserved until it is restored (the unique key uq_page_redirect_from, case-insensitive);
//   - it is not a page's address, since the page always comes first and the redirect would never be used;
//   - a redirect never goes to its own address, nor to a page that is missing or in the bin;
//   - no chain: the address it goes to does not forward on, and no other redirect forwards to its old address
//     (a loop is a chain that comes back).
// Every change runs under one named lock, so two admins can't each save half of a loop at the same moment.
// Left for P8.4: automatic 301s when a page's address changes, collapsing their chains, and reserved addresses.
const { sequelize } = require("../../bootstrap/database");
const log = require("../../helpers/log.helper");
const { siteNow } = require("../../helpers/clock.helper");
const { searchWords, wordGroups } = require("../../helpers/search.helper");
const { wallText } = require("../../helpers/db-date.helper");
const { withNamedLock } = require("../../helpers/lock.helper");
const { affectedOf, insertIdOf } = require("./builder.versions");

const { ADDRESS_LOCK: LOCK, REDIRECT_AT } = require("./builder.address");
const BUSY = "Someone else is changing redirects right now. Please try again in a moment.";
const NOT_FOUND = "That redirect can't be found.";
const PAGE_MISSING = "That page can't be found. Choose another page.";
const PAGE_IN_BIN = "That page is in the bin. Restore it first, or choose another page.";
const NOT_TWICE = "so visitors are not sent twice.";

/* A target page is joined only when it is a page's main row; anything else reads as missing. */
const JOIN = "FROM dtm_page_redirect r LEFT JOIN dtm_page p ON p.id = r.to_page_id AND p.kind = 'page' AND p.parent_id IS NULL";
const COLUMNS = "r.id, r.from_path, r.to_page_id, r.to_path, r.status_code, r.created_from, r.created_by, r.created_date, r.deleted_date, p.entry_key AS to_key, p.name AS to_name, p.slug AS to_slug, p.deleted_date AS to_page_deleted";

const SQL = Object.freeze({
  /* The list and its count; the WHERE and ORDER BY are built from fixed parts by listQuery(). */
  LIST_SELECT: `SELECT ${COLUMNS} ${JOIN}`,
  LIST_COUNT: `SELECT COUNT(*) AS total ${JOIN}`,
  BY_ID: `SELECT ${COLUMNS} ${JOIN} WHERE r.id = :id`,
  /* Through uq_page_redirect_from; its collation ignores case, as sniff-node's lookup does. */
  BY_FROM: REDIRECT_AT,
  /* Through uq_page_address: a page's main row, in the bin or not (a page in the bin keeps its address). */
  PAGE_AT: "SELECT entry_key, name FROM dtm_page WHERE page_address = :address",
  /* Through uq_page_main_entry. */
  TARGET_PAGE: "SELECT id, slug, name, deleted_date FROM dtm_page WHERE main_entry = :entry",
  /* Whether the address a redirect goes to forwards on (uq_page_redirect_from). */
  FORWARDS_FROM: "SELECT r.id, r.to_path, p.slug AS to_slug FROM dtm_page_redirect r LEFT JOIN dtm_page p ON p.id = r.to_page_id AND p.kind = 'page' AND p.parent_id IS NULL WHERE r.from_path = :target AND r.deleted_date IS NULL AND r.id <> :id",
  /* Whether another redirect forwards to this old address, with or without a query or a fragment. to_path has no
     key: the table holds a few hundred redirects, and this runs only when one is saved. */
  FORWARDS_TO: "SELECT id, from_path FROM dtm_page_redirect WHERE deleted_date IS NULL AND id <> :id AND (to_path = :from OR to_path LIKE :query ESCAPE '!' OR to_path LIKE :fragment ESCAPE '!') ORDER BY id LIMIT 1",
  INSERT: "INSERT INTO dtm_page_redirect (from_path, to_page_id, to_path, status_code, created_from, created_by, created_date) VALUES (:from, :page, :path, :status, 'manual', :by, :now)",
  UPDATE: "UPDATE dtm_page_redirect SET from_path = :from, to_page_id = :page, to_path = :path, status_code = :status WHERE id = :id",
  BIN: "UPDATE dtm_page_redirect SET deleted_date = :now WHERE id = :id AND deleted_date IS NULL",
  RESTORE: "UPDATE dtm_page_redirect SET deleted_date = NULL WHERE id = :id AND deleted_date IS NOT NULL",
});

/* The list's columns, each sorted on the server; every order ends on the id so paging never repeats a row. */
const TARGET = "COALESCE(CONCAT('/', p.slug), r.to_path)";
const SORTS = Object.freeze({ id: "r.id", from_path: "r.from_path", to: TARGET, status_code: "r.status_code", created_from: "r.created_from", created_date: "r.created_date" });

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });
const invalid = (field, message) => fail(400, "validation", message, { field });
const run = (sql, replacements) => sequelize.query(sql, { replacements });
const rowsOf = async (sql, replacements) => (await run(sql, replacements))[0];
const wallOrNull = (value) => wallText(value) || null;

/**
 * The one form of an address sniff-node compares: lower case, no trailing slash (its normalise()).
 *
 * @param {string} address - An address starting with "/".
 * @returns {string} The address in that form.
 */
function normalise(address) {
  const trimmed = address.toLowerCase().replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

/**
 * The path a visitor is sent to, without its query or fragment; null for a link to another site.
 *
 * @param {string} address - A site address ("/...") or an https link.
 * @returns {(string|null)} The path.
 */
const pathOf = (address) => (address.startsWith("/") ? address.split(/[?#]/)[0] : null);

/**
 * The LIKE patterns for another redirect's target that is this old address followed by a query or a fragment.
 * "!" is the escape character, so a % or _ in the address is taken literally.
 *
 * @param {string} from - The old address.
 * @returns {{query: string, fragment: string}} The two patterns.
 */
function forwardsToPatterns(from) {
  const literal = String(from).replace(/[!%_]/g, (c) => `!${c}`);
  return { query: `${literal}?%`, fragment: `${literal}#%` };
}

/**
 * Where a stored redirect goes, as the admin reads it.
 *
 * @param {object} row - A row read with COLUMNS.
 * @returns {object} `{type: "page", key, name, address, in_bin}` (with `missing: true` when the page is gone), or
 *   `{type: "address", address}`.
 */
function targetOf(row) {
  if (row.to_page_id === null || row.to_page_id === undefined) return { type: "address", address: row.to_path };
  if (row.to_key === null || row.to_key === undefined) return { type: "page", key: null, name: null, address: null, in_bin: false, missing: true };
  return { type: "page", key: row.to_key, name: row.to_name, address: `/${row.to_slug || ""}`, in_bin: Boolean(wallOrNull(row.to_page_deleted)) };
}

/**
 * A stored redirect as the admin reads it.
 *
 * @param {object} row - A row read with COLUMNS.
 * @returns {object} The redirect.
 */
function redirectOf(row) {
  const deleted = wallOrNull(row.deleted_date);
  return {
    id: Number(row.id),
    from_path: row.from_path,
    to: targetOf(row),
    status_code: Number(row.status_code),
    created_from: row.created_from,
    created_by: Number(row.created_by),
    created_date: wallOrNull(row.created_date),
    in_bin: Boolean(deleted),
    deleted_date: deleted,
  };
}

/**
 * What a redirect is, for the activity log: never more than its own fields.
 *
 * @param {object} redirect - From redirectOf().
 * @returns {object} The facts logged.
 */
const facts = (redirect) => ({ redirect: redirect.id, from_path: redirect.from_path, to: redirect.to.address, to_page: redirect.to.type === "page" ? redirect.to.key : null, status_code: redirect.status_code });

/**
 * Writes one change to the activity log.
 *
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {string} logType - What happened.
 * @param {string} what - The words after the redirect, for example "added".
 * @param {object} now - The redirect after the change.
 * @param {(object|null)} [before] - The redirect before it, for a change.
 * @returns {Promise<void>} Settles when written.
 */
const record = (actor, logType, what, now, before = null) =>
  log.writeActivity({ user: actor.user, logType, description: `Redirect #${now.id} ${now.from_path} -> ${now.to.address} (${now.status_code}): ${what} by admin ${actor.id}`, newData: facts(now), oldData: before ? facts(before) : null });

/**
 * One redirect, read whole.
 *
 * @param {number} id - The redirect's id.
 * @returns {Promise<(object|null)>} The redirect, or null.
 */
async function read(id) {
  const [row] = await rowsOf(SQL.BY_ID, { id });
  return row ? redirectOf(row) : null;
}

/**
 * Finds the page a redirect is to go to, by its key.
 *
 * @param {string} key - The page's entry key.
 * @returns {Promise<({page: {id: number, slug: string, deleted: boolean}}|{problem: object})>} The page, or why not.
 */
async function pageNamed(key) {
  const [page] = await rowsOf(SQL.TARGET_PAGE, { entry: `page:${key}` });
  if (!page) return { problem: invalid("to_page", PAGE_MISSING) };
  return { page: { id: Number(page.id), slug: page.slug || "", deleted: Boolean(wallOrNull(page.deleted_date)) } };
}

/**
 * Checks a redirect as it would be stored, against everything else; nothing is written here.
 *
 * @param {{from: string, page: (null|{slug: string, deleted: boolean}), path: (string|null)}} wanted -
 *   The old address, and the page or the address it goes to.
 * @param {number} id - The redirect's own id (0 for a new one), never counted against itself.
 * @returns {Promise<(object|null)>} The answer when it is refused, or null.
 */
async function problemOf({ from, page, path }, id) {
  const field = page ? "to_page" : "to_path";
  if (page && page.deleted) return invalid("to_page", PAGE_IN_BIN);
  const target = page ? `/${page.slug}` : pathOf(path);
  if (target !== null && normalise(target) === normalise(from)) return invalid(field, "A redirect can't go to its own address.");

  const same = (await rowsOf(SQL.BY_FROM, { from })).find((row) => Number(row.id) !== id);
  if (same && wallOrNull(same.deleted_date)) return fail(409, "redirect_in_bin", `This old address has a redirect in the bin (#${Number(same.id)}). Restore that one and change it instead.`, { field: "from_path" });
  if (same) return fail(409, "redirect_taken", `This old address already forwards somewhere (redirect #${Number(same.id)}). Change that one instead.`, { field: "from_path" });

  const [owner] = await rowsOf(SQL.PAGE_AT, { address: normalise(from).slice(1) });
  if (owner) return fail(409, "address_is_page", `A page uses this address (${owner.name}), and a page always comes first, so this redirect would never be used.`, { field: "from_path" });

  if (target !== null) {
    const [onward] = await rowsOf(SQL.FORWARDS_FROM, { target, id });
    if (onward) {
      const next = onward.to_path !== null && onward.to_path !== undefined ? onward.to_path : onward.to_slug !== null && onward.to_slug !== undefined ? `/${onward.to_slug}` : "another page";
      return fail(409, "redirect_chain", `That address already forwards to ${next} (redirect #${Number(onward.id)}). Point this redirect straight there, ${NOT_TWICE}`, { field });
    }
  }
  const [earlier] = await rowsOf(SQL.FORWARDS_TO, { id, from, ...forwardsToPatterns(from) });
  if (earlier) return fail(409, "redirect_chain", `Redirect #${Number(earlier.id)} (${earlier.from_path}) already forwards to this old address. Change that one first, ${NOT_TWICE}`, { field: "from_path" });
  return null;
}

/**
 * Reads the request's target into what problemOf() checks.
 *
 * @param {{from_path: string, to_page?: string, to_path?: string}} input - The checked request.
 * @returns {Promise<({wanted: object}|{problem: object})>} What is wanted, or why not.
 */
async function wantedOf(input) {
  if (input.to_page) {
    const found = await pageNamed(input.to_page);
    return found.problem ? found : { wanted: { from: input.from_path, page: found.page, path: null } };
  }
  return { wanted: { from: input.from_path, page: null, path: input.to_path } };
}

/* The answer for an old address another admin stored between this save's check and its write. */
const raced = () => fail(409, "redirect_taken", "Another redirect has just been given this old address. Open the list again to see it.", { field: "from_path" });
const isTaken = (error) => error && (error.name === "SequelizeUniqueConstraintError" || (error.original && error.original.code === "ER_DUP_ENTRY") || /uq_page_redirect_from|Duplicate entry/.test(String(error.message)));
const sentence = (redirect) => `Visitors to ${redirect.from_path} now go to ${redirect.to.address}.`;

/**
 * Adds a redirect, made by hand.
 *
 * @param {{from_path: string, to_page?: string, to_path?: string, status_code: number}} input - The checked request.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {{now?: Date}} [options] - The moment, for tests.
 * @returns {Promise<object>} The redirect as stored, or why it was refused (400, 409).
 */
function add(input, actor, { now = new Date() } = {}) {
  return withNamedLock(LOCK, BUSY, async () => {
    const found = await wantedOf(input);
    if (found.problem) return found.problem;
    const problem = await problemOf(found.wanted, 0);
    if (problem) return problem;
    let id;
    try {
      id = insertIdOf(await run(SQL.INSERT, { from: input.from_path, page: found.wanted.page ? found.wanted.page.id : null, path: found.wanted.path, status: input.status_code, by: Number(actor.id), now: siteNow(now) }));
    } catch (error) {
      if (isTaken(error)) return raced();
      throw error;
    }
    const stored = await read(id);
    await record(actor, "Builder redirect added", "added", stored);
    return ok(`Redirect added. ${sentence(stored)}`, "builder_redirect", stored);
  });
}

/**
 * Changes a redirect's old address, where it goes and how; who made it and when stay.
 *
 * @param {number} id - The redirect's id.
 * @param {{from_path: string, to_page?: string, to_path?: string, status_code: number}} input - The checked request.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @returns {Promise<object>} The redirect as stored, or why not (400, 404, 409).
 */
function change(id, input, actor) {
  return withNamedLock(LOCK, BUSY, async () => {
    const before = await read(id);
    if (!before) return fail(404, "not_found", NOT_FOUND);
    if (before.in_bin) return fail(409, "in_bin", "This redirect is in the bin. Restore it first, then change it.");
    const found = await wantedOf(input);
    if (found.problem) return found.problem;
    const problem = await problemOf(found.wanted, id);
    if (problem) return problem;
    try {
      await run(SQL.UPDATE, { id, from: input.from_path, page: found.wanted.page ? found.wanted.page.id : null, path: found.wanted.path, status: input.status_code });
    } catch (error) {
      if (isTaken(error)) return raced();
      throw error;
    }
    const stored = await read(id);
    await record(actor, "Builder redirect changed", "changed", stored, before);
    return ok(`Redirect saved. ${sentence(stored)}`, "builder_redirect", stored);
  });
}

/**
 * Moves a redirect to the bin: it stops working, and its old address stays reserved.
 *
 * @param {number} id - The redirect's id.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {{now?: Date}} [options] - The moment, for tests.
 * @returns {Promise<object>} The redirect; one already in the bin is answered as it is (404 when missing).
 */
function bin(id, actor, { now = new Date() } = {}) {
  return withNamedLock(LOCK, BUSY, async () => {
    const before = await read(id);
    if (!before) return fail(404, "not_found", NOT_FOUND);
    // The UPDATE only moves a redirect that is in use, so a second click (or two admins at once) changes nothing.
    if (affectedOf(await run(SQL.BIN, { id, now: siteNow(now) })) < 1) return ok("This redirect is already in the bin.", "builder_redirect", await read(id));
    const stored = await read(id);
    await record(actor, "Builder redirect moved to the bin", "moved to the bin", stored);
    return ok("Redirect moved to the bin. Its old address stays reserved until it is restored.", "builder_redirect", stored);
  });
}

/**
 * Brings a redirect back from the bin, after checking it again against what changed while it was there.
 *
 * @param {number} id - The redirect's id.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @returns {Promise<object>} The redirect; one in use is answered as it is (400, 404, 409 when refused).
 */
function restore(id, actor) {
  return withNamedLock(LOCK, BUSY, async () => {
    const before = await read(id);
    if (!before) return fail(404, "not_found", NOT_FOUND);
    // One in use is answered as it is, never checked again: an imported chain already in use is not this click's to fix.
    if (!before.in_bin) return ok("This redirect is already in use.", "builder_redirect", before);
    let page = null;
    if (before.to.type === "page") {
      if (before.to.missing) return invalid("to_page", PAGE_MISSING);
      page = { slug: before.to.address.slice(1), deleted: before.to.in_bin };
    }
    const problem = await problemOf({ from: before.from_path, page, path: page ? null : before.to.address }, id);
    if (problem) return problem;
    if (affectedOf(await run(SQL.RESTORE, { id })) < 1) return ok("This redirect is already in use.", "builder_redirect", await read(id));
    const stored = await read(id);
    await record(actor, "Builder redirect restored", "restored", stored);
    return ok(`Redirect restored. ${sentence(stored)}`, "builder_redirect", stored);
  });
}

/**
 * One redirect.
 *
 * @param {number} id - The redirect's id.
 * @returns {Promise<object>} The redirect, or 404.
 */
async function one(id) {
  const found = await read(id);
  return found ? ok("Fetched.", "builder_redirect", found) : fail(404, "not_found", NOT_FOUND);
}

/**
 * The list query: fixed parts only, with every value bound.
 *
 * @param {{state?: string, status_code?: number, created_from?: string, search?: string}} filters - The checked filters.
 * @param {{sort: string, order: string, perPage: number, offset: number}} paging - From parseListQuery().
 * @returns {{sql: string, countSql: string, replacements: object}} The page of rows, the count and their values.
 */
function listQuery(filters, { sort, order, perPage, offset }) {
  const where = [];
  const replacements = {};
  const state = filters.state || "active";
  if (state === "active") where.push("r.deleted_date IS NULL");
  else if (state === "bin") where.push("r.deleted_date IS NOT NULL");
  if (filters.status_code) {
    where.push("r.status_code = :status");
    replacements.status = Number(filters.status_code);
  }
  if (filters.created_from) {
    where.push("r.created_from = :madeBy");
    replacements.madeBy = filters.created_from;
  }
  /* Owner, 18 Dec 2026: every word must be found (AND), each anywhere in any field searched (OR). */
  const found = wordGroups(searchWords(filters.search).map((text) => ({ text })), (w) => [`r.from_path LIKE ${w.like}`, `r.to_path LIKE ${w.like}`, `p.name LIKE ${w.like}`, `p.slug LIKE ${w.like}`]);
  if (found.sql) {
    where.push(found.sql);
    Object.assign(replacements, found.replacements);
  }
  const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  const way = order === "asc" ? "ASC" : "DESC";
  const key = Object.prototype.hasOwnProperty.call(SORTS, sort) ? sort : "created_date";
  const column = SORTS[key];
  // A target whose page is gone has no address: it sorts last whichever way the list is read.
  const orderSql = key === "id" ? `r.id ${way}` : key === "to" ? `(${column} IS NULL) ASC, ${column} ${way}, r.id ${way}` : `${column} ${way}, r.id ${way}`;
  return { sql: `${SQL.LIST_SELECT}${whereSql} ORDER BY ${orderSql} LIMIT :limit OFFSET :offset`, countSql: `${SQL.LIST_COUNT}${whereSql}`, replacements: { ...replacements, limit: perPage, offset } };
}

/**
 * One page of redirects and the count of all that match.
 *
 * @param {object} filters - The checked filters.
 * @param {{page: number, perPage: number, offset: number, sort: string, order: string}} paging - From parseListQuery().
 * @returns {Promise<{rows: object[], total: number, page: number, perPage: number}>} For response.list().
 */
async function list(filters, paging) {
  const built = listQuery(filters, paging);
  const [found, [count]] = await Promise.all([rowsOf(built.sql, built.replacements), rowsOf(built.countSql, built.replacements)]);
  return { rows: found.map(redirectOf), total: Number(count && count.total) || 0, page: paging.page, perPage: paging.perPage };
}

module.exports = { SQL, SORTS, LOCK, forwardsToPatterns, listQuery, list, one, add, change, bin, restore };
