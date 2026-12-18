// Page manager (owner, 8 Dec 2026): the owner asked for a way to change the app's page content that
// needs no new release of the app. An admin changes the words, section switches and pictures of 21 app
// content pages; the changes wait as a draft, are reviewed, then published. sniff-node lays the
// PUBLISHED changes over the page files when it serves a page (src/services/pageEdits.service.js),
// so the app shows them on its next ask - no app release.
//
// Table dtm_page (P1.5, 9 Dec 2026; the page builder's columns come from
// sniff-node/scripts/page-builder-tables-2026-12-09.sql), kept the way WordPress keeps posts: one
// MAIN row per page (kind 'page', entry_key = the page's key, slug = its address, content_type
// 'edits') carrying the live version whole, and one row per version pointing to it (kind
// 'revision', parent_id = the main row): at most one open 'draft' (unique key uq_page_open_draft),
// published versions never changed again, thrown-away drafts 'discarded'. No main row = the page
// file's own words. A version holds only the changed fields, each with the fingerprint of the words
// it replaced. dtm_page's older columns are NOT NULL with no default, so every INSERT fills them.
// Who saved or published a version is kept as an id; the name is read from dtm_user beside it.
//
// Two admins never overwrite each other: every write runs under the page's named lock and names
// the draft it started from ("<version>.<revision>": its version_no and lock_version); a stale one
// is refused with 409.
//
// Pages: read from sniff-node itself, GET <LIVE_BACKEND_BASE_URL>/api/page-source/<key> (owner, 8 Dec
// 2026: "Through sniff-node") - the page exactly as the file sniff-node serves holds it, so the
// admin fingerprints the very words sniff-node lays edits on, with no folder setting here and with
// the two servers free to run on different machines. Read fresh every time: a page file changed by
// a deploy is seen at once. A new picture is written to <APP_MEDIA_DIR>/app-images/pages, the folder sniff-node serves the app's pictures
// from. Uploaded pictures are never removed: a draft, an earlier version or a cached page may still
// name them, and a stray file costs nothing while a missing one breaks a page.
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const path = require("node:path");
const sharp = require("sharp");
const { sequelize } = require("../../bootstrap/database");
const { removablePage } = require("../builder/builder.page-policy");
const { siteNow } = require("../../helpers/clock.helper");
const { withNamedLock } = require("../../helpers/lock.helper");
const { wallText } = require("../../helpers/db-date.helper");
const log = require("../../helpers/log.helper");
const { adminPort } = require("../../config/env");
const content = require("./pages.content");
const mediaLibrary = require("../builder/builder.media");
const { isLibraryPicture, confirmedPictures } = require("./pages.pictures");
const pageHtml = require("./pages.html");
const pageLists = require("./pages.lists");
const { PAGES, pageOf } = require("./pages.registry");
const pageList = require("./pages.list");
const { previewLinks } = require("./pages.preview");
const { BUILDER_COLUMNS } = require("../../models/page.models");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const UNKNOWN_PAGE = "That page is not one the Page manager looks after.";
const NOT_SET_UP = "The Page manager can't read the app's pages: LIVE_BACKEND_BASE_URL is not set on this admin server. Ask a developer to set it to the app server's address.";
const UPLOADS_NOT_SET_UP = "Picture storage is unavailable. Check the media library’s S3 setup or the app picture folder.";
const SOURCE_UNREACHABLE = "The app server could not be reached to read this page. Please try again in a moment.";
const SOURCE_OUTDATED = "The app server does not have the Page manager's reader yet. Ask a developer to deploy the sniff-node update that adds /api/page-source.";
const SOURCE_INVALID = "The app server sent this page in a form the Page manager does not recognise. Ask a developer to check it.";
const SOURCE_IS_ADMIN = "LIVE_BACKEND_BASE_URL points at this admin server, not at the app server. Set it to the address sniff-node runs on (for example http://localhost:3000 on a computer that runs both), then restart the admin server.";
const PAGE_MISSING = "This page is not in the app server's content. Ask a developer to check the app server is up to date.";
/* The longest wait for sniff-node's answer: a page is at most a few hundred KB, read from memory there. */
const SOURCE_TIMEOUT_MS = 8000;
const BUSY = "Someone else is changing this page right now. Please try again in a moment.";
const CHANGED = "Someone else changed this page after you opened it. Open it again to see their changes, then make yours.";
/*
 * A page's main row with its open draft, each found through a unique key (main_entry 'page:<key>'
 * and open_draft_of), and the names of who published the live version and who last saved the draft.
 */
const CURRENT_SQL =
  "SELECT m.id AS main_id, m.state AS main_state, m.version_no AS live_version, m.content AS live_edits, m.note AS live_note, m.published_by AS live_by, m.published_date AS live_published_date, lu.firstname AS live_by_first, lu.lastname AS live_by_last, " +
  "d.id AS draft_id, d.version_no AS draft_version, d.lock_version AS draft_revision, d.content AS draft_edits, d.note AS draft_note, d.updated_by AS draft_by, d.updated_date AS draft_updated_date, du.firstname AS draft_by_first, du.lastname AS draft_by_last " +
  "FROM dtm_page m LEFT JOIN dtm_page d ON d.open_draft_of = m.id LEFT JOIN dtm_user lu ON lu.id = m.published_by LEFT JOIN dtm_user du ON du.id = d.updated_by WHERE m.main_entry = :entry";
/*
 * The list: the same rows for every page at once. It never reads the stored changes (up to 2 MB a
 * version): each version comes with its id and SHA-256, and countsOf() gives its number of changes.
 */
const LIST_SQL =
  "SELECT m.entry_key AS screen_key, m.id AS main_id, m.state AS main_state, m.version_no AS live_version, m.content_hash AS live_hash, m.published_by AS live_by, m.published_date AS live_published_date, lu.firstname AS live_by_first, lu.lastname AS live_by_last, " +
  "d.id AS draft_id, d.version_no AS draft_version, d.content_hash AS draft_hash, d.updated_by AS draft_by, d.updated_date AS draft_updated_date, du.firstname AS draft_by_first, du.lastname AS draft_by_last " +
  "FROM dtm_page m LEFT JOIN dtm_page d ON d.open_draft_of = m.id LEFT JOIN dtm_user lu ON lu.id = m.published_by LEFT JOIN dtm_user du ON du.id = d.updated_by WHERE m.main_entry IN (:entries)";
/* The versions shown under History: the published ones, newest first (uq_page_version reads them in order). */
const HISTORY_SQL =
  "SELECT v.version_no AS version, v.note, v.id, v.content_hash AS hash, v.published_by, v.published_date, u.firstname AS by_first, u.lastname AS by_last FROM dtm_page v LEFT JOIN dtm_user u ON u.id = v.published_by WHERE v.parent_id = :main AND v.kind = 'revision' AND v.state = 'published' ORDER BY v.version_no DESC LIMIT 30";
/*
 * The number of changes in stored versions not counted before. JSON_VALID first: JSON_LENGTH fails
 * the whole query on text that is not JSON. Parsing is the cost (measured on MySQL 9.7: about 20 ms
 * for 300 KB, 150 ms for 2 MB), so it runs once per version's text, never on every load.
 */
const COUNT_SQL = "SELECT id, content_hash AS hash, IF(JSON_VALID(content), JSON_LENGTH(content), 0) AS edit_count FROM dtm_page WHERE id IN (:ids)";
/* How many counts are kept; the oldest goes first. Each is kept with its 64-character SHA-256: a few hundred KB at most. */
const COUNTS_KEPT = 1000;
/* The number of changes of each stored text, by its SHA-256: the same text always holds the same number. */
const countsByHash = new Map();
const PREVIEW_REVISION_SQL = "SELECT v.content AS edits, v.content_hash AS hash FROM dtm_page m JOIN dtm_page v ON v.parent_id=m.id AND v.kind='revision' AND v.state='published' AND v.version_no=:version WHERE m.main_entry=:entry AND m.content_type='edits' AND m.deleted_date IS NULL LIMIT 1";
const RESTORE_SOURCE_SQL = "SELECT id, version_no AS version, content AS edits FROM dtm_page WHERE parent_id = :main AND version_no = :version AND kind = 'revision' AND state = 'published'";
const NEXT_VERSION_SQL = "SELECT COALESCE(MAX(version_no), 0) + 1 AS next FROM dtm_page WHERE parent_id = :main";
/* The older columns get the blanks the old site's own pages hold; status '0' keeps the page off the old site's lists. */
const INSERT_MAIN_SQL =
  "INSERT INTO dtm_page (kind, entry_key, parent_id, slug, name, description, image_name, image_title, image_alt, gallery_image, meta_title, meta_description, meta_keyword, sort_order, status, created_date, updated_date, user_id, image2, state, version_no, lock_version, content_type, schema_version, content_bytes, updated_by) " +
  "VALUES ('page', :key, NULL, :slug, :name, '', '', '', '', '', '', '', '', 0, '0', :now, :now, :by, '', 'unpublished', 0, 0, 'edits', 1, 0, :by)";
const INSERT_DRAFT_SQL =
  "INSERT INTO dtm_page (kind, entry_key, parent_id, slug, name, description, image_name, image_title, image_alt, gallery_image, meta_title, meta_description, meta_keyword, sort_order, status, created_date, updated_date, user_id, image2, state, version_no, lock_version, content_type, schema_version, content, content_bytes, content_hash, note, restored_from_id, updated_by) " +
  "VALUES ('revision', :key, :main, :slug, :name, '', '', '', '', '', '', '', '', 0, '0', :now, :now, :by, '', 'draft', :version, 1, 'edits', 1, :content, :bytes, :hash, :note, :from, :by)";
const DRAFT_ONLY = "WHERE id = :id AND kind = 'revision' AND state = 'draft' AND lock_version = :revision";
const SAVE_DRAFT_SQL = `UPDATE dtm_page SET content = :content, content_bytes = :bytes, content_hash = :hash, note = :note, lock_version = lock_version + 1, updated_by = :by, updated_date = :now ${DRAFT_ONLY}`;
const RESTORE_DRAFT_SQL = `UPDATE dtm_page SET content = :content, content_bytes = :bytes, content_hash = :hash, note = :note, restored_from_id = :from, lock_version = lock_version + 1, updated_by = :by, updated_date = :now ${DRAFT_ONLY}`;
const FREEZE_SQL = `UPDATE dtm_page SET state = 'published', published_by = :by, published_date = :now ${DRAFT_ONLY}`;
const COPY_LIVE_SQL =
  "UPDATE dtm_page SET state = 'published', version_no = :version, content = :content, content_bytes = :bytes, content_hash = :hash, note = :note, published_by = :by, published_date = :now, updated_by = :by, updated_date = :now, lock_version = lock_version + 1 WHERE id = :main AND kind = 'page' AND parent_id IS NULL";
const DISCARD_SQL = `UPDATE dtm_page SET state = 'discarded', updated_by = :by, updated_date = :now ${DRAFT_ONLY}`;
/*
 * The most a draft's changes may take in the `edits` column. The whole Terms of Service is about
 * 150 KB of words, so this leaves room for every field of any page rewritten with formatting, and it
 * stays far below MEDIUMTEXT (16 MB) and the server's max_allowed_packet (64 MB on staging; 4 MB is
 * the smallest default of any MySQL or MariaDB in use).
 */
const DRAFT_MAX_BYTES = 2 * 1024 * 1024;
const TOO_LARGE = "This draft is too large to save: its changes come to more than 2 MB. Please shorten some of them.";
const TABLE_MISSING = "Changes can't be saved yet: the Page manager's table is not set up on this database. Ask a developer to run sniff-node/scripts/page-builder-tables-2026-12-09.sql (it adds the page builder's columns to dtm_page and two tables beside it).";
const REPORT_EVERY_MS = 60 * 1000;
let lastTableReport = 0;
/* The columns the page builder's SQL adds to dtm_page: a query naming one before that SQL has run fails with "Unknown column". */
const BUILDER_COLUMN_SET = new Set(BUILDER_COLUMNS);

/**
 * Whether an error says the page builder's columns are not on this database's dtm_page yet (its SQL
 * has not been run), or dtm_page itself is missing. Only that: an unknown column that is not one of
 * the builder's, another table missing, or any other database error still fails loudly.
 *
 * @param {Error} error - What a query threw.
 * @returns {boolean} True when the Page manager's columns are missing.
 */
function tableMissing(error) {
  const cause = (error && (error.original || error.parent)) || error || {};
  const message = String(cause.sqlMessage || cause.message || (error && error.message) || "");
  let missing = false;
  if (cause.code === "ER_BAD_FIELD_ERROR" || Number(cause.errno) === 1054) {
    const named = /Unknown column '(?:[^']*\.)?([^'.]+)'/.exec(message);
    missing = Boolean(named) && BUILDER_COLUMN_SET.has(named[1]);
  } else if (cause.code === "ER_NO_SUCH_TABLE" || Number(cause.errno) === 1146) {
    missing = /\bdtm_page' doesn't exist/.test(message);
  }
  // Said once a minute in the server log, not on every request, so the cause is never silent.
  if (missing && Date.now() - lastTableReport >= REPORT_EVERY_MS) {
    lastTableReport = Date.now();
    console.error(`[pages] dtm_page has no page builder columns on this database (${message}): run sniff-node/scripts/page-builder-tables-2026-12-09.sql. Pages open with their original words; changes answer 503.`);
  }
  return missing;
}

/**
 * The answer for a write the database refused as a double through one of dtm_page's unique keys:
 * another page already at this page's address, or a version someone saved at the same moment.
 *
 * @param {Error} error - What the write threw.
 * @param {{key: string, path: string}} page - The registry entry of the page.
 * @returns {object|null} The 409 to send, or null when the error is not a refused double.
 */
function doubleRefused(error, page) {
  const cause = (error && (error.original || error.parent)) || {};
  if (cause.code !== "ER_DUP_ENTRY" && Number(cause.errno) !== 1062) return null;
  const message = String(cause.sqlMessage || cause.message || "");
  const keyName = (/for key '(?:[^']*\.)?([^'.]+)'/.exec(message) || [])[1] || "";
  console.error(`[pages] ${page.key}: dtm_page refused a double (${keyName || message})`);
  if (keyName === "uq_page_address") return fail(409, "address_taken", `Another page already uses this page's address (${page.path}), so its changes can't be saved. Ask a developer to check the page addresses.`);
  return fail(409, "changed", CHANGED);
}

/**
 * Wraps a write so a missing table answers 503 in plain words instead of a 500.
 *
 * @param {Function} work - The write.
 * @returns {Function} The same write, answering 503 "table_missing" when the table is missing.
 */
const unlessTableMissing = (work) =>
  async function guarded(...args) {
    try {
      return await work(...args);
    } catch (error) {
      if (tableMissing(error)) return fail(503, "table_missing", TABLE_MISSING);
      throw error;
    }
  };
const CLEANED = (count) => ` Some formatting the app can't show (such as scripts, pictures or unsafe links) was taken out of ${count} field${count === 1 ? "" : "s"}. Please check ${count === 1 ? "it" : "them"} before you publish.`;
// A picture name as the page files write it (sniff-node's PICTURE_FILE_NAME): never a path that climbs out.
const SHIPPED_PICTURE = /^(?:[A-Za-z0-9][A-Za-z0-9 ._-]*\/)*[A-Za-z0-9][A-Za-z0-9 ._-]*\.(?:webp|png|jpe?g|gif|avif)$/i;

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());
const dirOf = (name) => {
  const dir = text(process.env[name]);
  return dir ? path.resolve(dir) : null;
};
const mediaDir = () => dirOf("APP_MEDIA_DIR");
const picturesDir = () => (mediaDir() ? path.join(mediaDir(), "app-images") : null);
// The app server (sniff-node): it serves the page sources and the pictures. Not BACKEND_BASE_URL, which on
// this admin server is its OWN address (email templates); owner, 8 Dec 2026: "rename to LIVE_BACKEND_BASE_URL".
const baseUrl = () => text(process.env.LIVE_BACKEND_BASE_URL).replace(/\/+$/, "").replace(/\/api$/i, "");
/** The web address of a picture in the app's pictures folder, or null when this server does not know its own address. */
const pictureUrl = (name) =>
  isLibraryPicture(name) ? name : typeof name === "string" && name && baseUrl() && !name.includes("..") ? `${baseUrl()}/media/app-images/${name.split("/").map(encodeURIComponent).join("/")}` : null;
/** Where the app's pictures are served from, so the builder can show any picture of a list by its name. */
const pictureBase = () => (baseUrl() ? `${baseUrl()}/media/app-images/` : null);
/** Whether two values of a field are the same: words and switches as they are, lists entry by entry. */
const same = (a, b) => a === b || (Array.isArray(a) && Array.isArray(b) && JSON.stringify(a) === JSON.stringify(b));
const pictureExists = (name) => {
  const dir = picturesDir();
  return Boolean(dir && content.UPLOADED_PICTURE.test(name) && fsSync.existsSync(path.join(dir, name)));
};
const parseEdits = (raw) => {
  try {
    const list = JSON.parse(String(raw));
    return Array.isArray(list) ? list.filter((edit) => edit && typeof edit.path === "string") : [];
  } catch {
    return [];
  }
};
/**
 * Whether a draft's changes would take more than DRAFT_MAX_BYTES in the `edits` column (bytes, not
 * characters: an emoji is four bytes there).
 *
 * @param {Array<object>} edits - The changes to store.
 * @returns {boolean} True when they are too large to save.
 */
const draftTooLarge = (edits) => Buffer.byteLength(JSON.stringify(edits), "utf8") > DRAFT_MAX_BYTES;
const tokenOf = (draft) => (draft ? `${Number(draft.version)}.${Number(draft.revision)}` : "none");
/* The page's key in dtm_page's unique key main_entry (kind ':' entry_key). */
const entryOf = (key) => `page:${key}`;
const sha256 = (value) => crypto.createHash("sha256").update(value, "utf8").digest("hex");
/**
 * Names the admin who saved or published a version, as dtm_user holds the name (as WordPress names a post's author).
 *
 * @param {?string} first - The admin's first name, when the user still exists.
 * @param {?string} last - The admin's last name.
 * @param {?number} id - Who saved it; 0 marks the original import, which nobody made.
 * @returns {string} The name, "Admin <id>" for a user who is gone, or "" when nobody is recorded.
 */
const nameOf = (first, last, id) => (id === null || id === undefined || Number(id) <= 0 ? "" : log.displayName({ firstname: first, lastname: last }) || `Admin ${id}`);
const isSet = (value) => value !== null && value !== undefined;
/* A raw INSERT answers [insertId, affectedRows] (Sequelize, mysql); a result header is read too. */
const insertIdOf = ([first]) => Number(first && typeof first === "object" ? first.insertId : first);

/**
 * Keeps the number of changes of one stored text.
 *
 * @param {(string|null)} hash - The text's SHA-256 (content_hash); nothing is kept without one.
 * @param {number} count - Its number of changes.
 * @returns {void}
 */
function rememberCount(hash, count) {
  if (!hash) return;
  if (!countsByHash.has(hash) && countsByHash.size >= COUNTS_KEPT) countsByHash.delete(countsByHash.keys().next().value);
  countsByHash.set(hash, count);
}

/**
 * The number of changes of each stored version: from the counts kept here, and for the rest from
 * one query that counts them in the database. A version without a SHA-256 (written by something
 * else) is counted every time.
 *
 * @param {Array<{id: number, hash: (string|null)}>} versions - The versions to count.
 * @returns {Promise<Map<number, number>>} Each version's id with its number of changes.
 */
async function countsOf(versions) {
  const counts = new Map();
  const unknown = [];
  for (const { id, hash } of versions) {
    if (hash && countsByHash.has(hash)) counts.set(id, countsByHash.get(hash));
    else unknown.push(id);
  }
  if (!unknown.length) return counts;
  const [rows] = await sequelize.query(COUNT_SQL, { replacements: { ids: unknown } });
  for (const row of rows) {
    const count = Number(row.edit_count) || 0;
    counts.set(Number(row.id), count);
    rememberCount(row.hash, count);
  }
  return counts;
}
/* A raw INSERT / UPDATE answers [insertId, affectedRows] or [header, header] depending on the statement; read either. */
const affectedOf = ([a, b]) => {
  for (const x of [b, a]) {
    if (typeof x === "number") return x;
    if (x && x.affectedRows !== undefined) return Number(x.affectedRows);
  }
  return 0;
};

const THIS_MACHINE = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);
/**
 * Whether an address is this admin server itself (this machine, the admin's own port): asking it
 * for a page would only reach the admin's own "not found".
 *
 * @param {string} address - The app server's address as configured.
 * @returns {boolean} True when it names this admin server.
 */
function pointsAtThisServer(address) {
  try {
    const url = new URL(address);
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    return THIS_MACHINE.has(url.hostname.toLowerCase()) && port === adminPort();
  } catch {
    return false;
  }
}

/**
 * Reads one page from sniff-node, exactly as its file holds it (GET /api/page-source/<key>).
 * sniff-node's answer is checked like any outside answer: it is used only when it is the page asked for.
 *
 * @param {{key: string}} page - The registry entry of the page.
 * @returns {Promise<{screen?: object, failure?: object}>} The page, or a failure to send.
 */
async function readScreen(page) {
  if (!baseUrl()) return { failure: fail(503, "not_set_up", NOT_SET_UP) };
  if (pointsAtThisServer(baseUrl())) return { failure: fail(503, "source_is_admin", SOURCE_IS_ADMIN) };
  let res;
  try {
    res = await fetch(`${baseUrl()}/api/page-source/${encodeURIComponent(page.key)}`, { headers: { Accept: "application/json", "X-Page-Picture-Sizes": "1" }, signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS) });
  } catch (error) {
    console.error(`[pages] ${page.key}: the app server could not be reached (${error.name}: ${error.message})`);
    return { failure: fail(503, "source_unreachable", SOURCE_UNREACHABLE) };
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (res.status === 404) {
    // sniff-node's own "no such page" names its type; any other 404 is a sniff-node without the reader.
    if (body && body.type === "page_source") return { failure: fail(503, "page_missing", PAGE_MISSING) };
    console.error(`[pages] ${page.key}: the app server has no /api/page-source (deploy the sniff-node update)`);
    return { failure: fail(503, "source_outdated", SOURCE_OUTDATED) };
  }
  const screen = body && body.success === "1" && body.data ? body.data.screen : null;
  const wordsOnly = ["sitemap", "subscription_success", "gift_card_view", "promotional"].includes(page.key) && body?.data?.key === page.key && !screen?.screen && Boolean(screen?.managed_content?.text);
  const named = screen?.screen === page.key && (Array.isArray(screen.sections) || ["layout", "not_found", "space_details", "gift_card_view", "promotional"].includes(page.key));
  if (!res.ok || (!wordsOnly && !named)) {
    console.error(`[pages] ${page.key}: the app server answered ${res.status} without the page asked for`);
    return { failure: fail(502, "source_invalid", SOURCE_INVALID) };
  }
  const source = wordsOnly && ["gift_card_view", "promotional"].includes(page.key) ? { ...screen, screen: page.key } : screen;
  return { screen: source, pictureSizes: body.data.picture_sizes || {} };
}

/**
 * The page's main row, its live version (the copy the main row carries) and its open draft.
 *
 * @param {string} key - The page's screen key.
 * @returns {Promise<{main: ({id: number}|null), live: (object|null), draft: (object|null)}>} Null where there is none.
 */
async function currentRows(key) {
  const [rows] = await sequelize.query(CURRENT_SQL, { replacements: { entry: entryOf(key) } });
  const row = rows[0];
  if (!row) return { main: null, live: null, draft: null };
  const live =
    row.main_state === "published" && Number(row.live_version) > 0
      ? { version: Number(row.live_version), edits: row.live_edits, note: row.live_note, published_by_name: nameOf(row.live_by_first, row.live_by_last, row.live_by), published_date: row.live_published_date }
      : null;
  const draft = isSet(row.draft_id)
    ? { id: Number(row.draft_id), version: Number(row.draft_version), revision: Number(row.draft_revision), edits: row.draft_edits, note: row.draft_note, updated_by_name: nameOf(row.draft_by_first, row.draft_by_last, row.draft_by), updated_date: row.draft_updated_date }
    : null;
  return { main: { id: Number(row.main_id) }, live, draft };
}

/**
 * GET / - the 21 pages with what is live and what waits as a draft, searched, filtered, sorted and
 * paged here (one small query; the list is the registry, not a table).
 *
 * @param {{search?: string, group?: string, status?: string}} query - The checked filters.
 * @param {{page: number, perPage: number, offset: number, limit: number, sort: string, order: string}} paging - The parsed paging.
 * @returns {Promise<object>} The outcome, with one page of rows and the total.
 */
async function list(query = {}, paging = { page: 1, perPage: 25, offset: 0, limit: 25, sort: "position", order: "asc" }, {includeBlocks = false} = {}) {
  let unified = null;
  let found = [];
  let tableReady = true;
  try {
    if (includeBlocks) {
      unified = await require("./pages.directory").directory(query,paging);
      found = unified.found;
    } else [found] = await sequelize.query(LIST_SQL, { replacements: { entries: PAGES.map((page) => entryOf(page.key)) } });
  } catch (error) {
    // Before the builder's columns exist every page shows its original words, exactly as the app does.
    if (!tableMissing(error)) throw error;
    tableReady = false;
  }
  const hasLive = (row) => row.main_state === "published" && Number(row.live_version) > 0;
  const counts = await countsOf([
    ...found.filter(row=>row.editor!=="blocks" && hasLive(row)).map((row) => ({ id: Number(row.main_id), hash: row.live_hash })),
    ...found.filter((row) => row.editor!=="blocks" && isSet(row.draft_id)).map((row) => ({ id: Number(row.draft_id), hash: row.draft_hash })),
  ]);
  const byKey = new Map();
  for (const row of found) {
    const entry = {};
    if (hasLive(row)) entry.live = { version: Number(row.live_version), edit_count: counts.get(Number(row.main_id)) || 0, published_by_name: nameOf(row.live_by_first, row.live_by_last, row.live_by), published_date: wallText(row.live_published_date) || null };
    if (isSet(row.draft_id)) entry.draft = { version: Number(row.draft_version), edit_count: counts.get(Number(row.draft_id)) || 0, updated_by_name: nameOf(row.draft_by_first, row.draft_by_last, row.draft_by), updated_date: wallText(row.draft_updated_date) || null };
    byKey.set(row.screen_key, entry);
  }
  const pages = PAGES.map((page, position) => pageList.rowOf(page, position, byKey.get(page.key) || {}));
  const matching = unified ? found.map(item => {
    const position = Number(item.position);
    const row = pageList.rowOf({key:item.screen_key,name:item.page_name,group:item.page_group,path:item.page_path},position,byKey.get(item.screen_key) || {});
    const blocks = item.editor === "blocks";
    return {
      ...row, id: blocks ? -Number(item.main_id) : position + 1, editor: item.editor, in_bin: Boolean(item.deleted_date),
      removable: blocks && removablePage(item.screen_key, item.page_path), trashed_at: wallText(item.deleted_date) || null,
      draft_token: row.draft ? row.draft.version + "." + Number(item.draft_revision) : "none",
      scheduled_at: wallText(item.scheduled_at) || null, scheduled_version: Number(item.scheduled_version) || null,
      status: item.scheduled_at ? "scheduled" : blocks && !row.live ? "draft" : row.status,
    };
  }) : pageList.sortRows(pageList.filterRows(pages, query), paging);
  const total = unified?.total ?? matching.length;
  const rows = (unified ? matching : matching.slice(paging.offset, paging.offset + paging.limit)).map(({ position, ...row }) => row);
  return ok("Pages", "pages_list", { rows, total, page: paging.page, per_page: paging.perPage, total_pages: Math.max(1, Math.ceil(total / paging.perPage)), content_ready: Boolean(baseUrl()), uploads_ready: Boolean(mediaDir()) || !mediaLibrary.storageProblem(), table_ready: tableReady });
}

/**
 * GET /:key - one page as the editor needs it: every section with its switch and fields, the
 * file's own value, what the app shows now, what the draft holds, and edits that no longer fit.
 *
 * @param {string} key - The page's screen key.
 * @returns {Promise<object>} The outcome.
 */
async function one(key) {
  const page = pageOf(key);
  if (!page) return fail(404, "not_found", UNKNOWN_PAGE);
  const { screen, failure, pictureSizes } = await readScreen(page);
  if (failure) return failure;
  let main = null;
  let draft = null;
  let live = null;
  let tableReady = true;
  try {
    ({ main, draft, live } = await currentRows(key));
  } catch (error) {
    // Before the builder's columns exist the page opens with its original words, to read.
    if (!tableMissing(error)) throw error;
    tableReady = false;
  }
  const liveEdits = live ? content.groupHostEdits(screen, parseEdits(live.edits)) : [];
  const draftEdits = draft ? content.groupHostEdits(screen, parseEdits(draft.edits)) : [];
  const liveStale = content.staleOf(screen, liveEdits);
  const draftStale = content.staleOf(screen, draftEdits);
  const byPath = (edits) => new Map(edits.map((edit) => [edit.path, edit]));
  const liveBy = byPath(liveEdits);
  const draftBy = byPath(draftEdits);

  /** Whether a stored edit is of its field's kind: a whole list for a list, words or a switch for anything else. */
  const usable = (field, edit) => Boolean(edit) && Boolean(field && field.kind === "list") === (edit.format === "list");

  /**
   * An edit's value in its field's own format: a list as the builder shows it; an HTML field shows
   * words stored before it took HTML as HTML, and a plain field shows stored HTML as its plain
   * words, so the editor never gets a mix.
   */
  const inFormat = (field, edit) => {
    if (field && field.kind === "list") return pageLists.listFromEdit(field, edit);
    if (!field || !field.format) return edit.value;
    if (field.format === "html") return edit.format === "html" ? edit.value : pageHtml.fromText(String(edit.value ?? ""));
    return edit.format === "html" ? (typeof edit.text === "string" ? edit.text : pageHtml.toText(edit.value)) : edit.value;
  };

  /** What one field or switch shows: the file's value, the app's now, the draft's, and stale words. */
  const state = (fieldPath, value, picture, field) => {
    const out = { value };
    const liveEdit = usable(field, liveBy.get(fieldPath)) ? liveBy.get(fieldPath) : null;
    const draftEdit = usable(field, draftBy.get(fieldPath)) ? draftBy.get(fieldPath) : null;
    out.current = liveEdit && !liveStale.has(fieldPath) ? inFormat(field, liveEdit) : value;
    if (liveEdit && liveStale.has(fieldPath)) out.stale_live = inFormat(field, liveEdit);
    if (draftEdit && !draftStale.has(fieldPath)) out.draft = inFormat(field, draftEdit);
    if (draftEdit && draftStale.has(fieldPath)) out.stale_draft = inFormat(field, draftEdit);
    // The editor starts from the draft when there is one, otherwise from what the app shows now.
    const start = draft ? (out.draft !== undefined ? out.draft : value) : out.current;
    out.start = start;
    out.edited = !same(start, value);
    if (picture) {
      out.url = pictureUrl(value);
      out.current_url = pictureUrl(out.current);
      if (out.draft !== undefined) out.draft_url = pictureUrl(out.draft);
    }
    return out;
  };

  /**
   * A list's state as it is sent: a legal text is long, so a copy equal to the one before it is left
   * out - `current` when it is the file's own list, `start` when it is what the app shows now, and
   * `draft` always (it is `start`).
   */
  const leanList = (shown) => {
    const { draft: _draft, ...out } = shown;
    if (same(out.start, out.current)) delete out.start;
    if (same(out.current, out.value)) delete out.current;
    return out;
  };

  const outline = content.inventory(screen);
  /* What publishing the draft would change in the app, old words to new, in page order. */
  const changes = [];
  const noteChange = (section, label, kind, fieldPath, shown, format) => {
    if (!draft || same(shown.start, shown.current)) return;
    const change = { path: fieldPath, section: section.label, label, kind, from: shown.current, to: shown.start };
    // An HTML change is shown formatted (cleaned again in the browser); a plain one as words.
    if (format) change.format = format;
    if (kind === "picture") Object.assign(change, { from_url: pictureUrl(shown.current), to_url: pictureUrl(shown.start) });
    changes.push(change);
  };
  /** A list's changes, entry by entry: what was changed, added, removed or moved. */
  const noteListChanges = (section, field, shown) => {
    if (!draft) return;
    for (const row of pageLists.diffList(field, shown.current, shown.start)) {
      changes.push({
        path: field.path,
        section: section.label,
        ...(row.group ? { group: row.group } : {}),
        label: row.label,
        kind: row.kind || "text",
        change: row.change,
        from: row.from,
        to: row.to,
        ...(row.format ? { format: row.format } : {}),
        ...(row.kind === "picture" ? { from_url: pictureUrl(row.from), to_url: pictureUrl(row.to) } : {}),
      });
    }
  };
  /** One field as it is sent, with its state; its change is noted for the list of changes. */
  const fieldOut = (section, field) => {
    // An HTML field's value is the file's words in HTML, so every value of the field compares alike.
    const { value, html, empty: _empty, ...rest } = field;
    const shown = state(field.path, field.format === "html" && field.kind !== "list" ? html : value, field.kind === "picture", field);
    if (field.kind === "list") {
      noteListChanges(section, field, shown);
      return { ...rest, ...leanList(shown) };
    }
    noteChange(section, field.label, field.kind, field.path, shown, field.format);
    return { ...rest, ...shown };
  };
  // The words of the page itself come first in the list of changes, as they do on the page.
  const pageFields = outline.page_fields.map((field) => fieldOut({ label: "Page" }, field));
  const sections = outline.sections.map((section) => {
    const switchState = state(section.switch_path, section.enabled, false);
    noteChange(section, "Shown in the app", "switch", section.switch_path, switchState);
    return {
      id: section.id,
      label: section.label,
      description: section.description,
      heading: section.heading,
      type: section.type,
      locked: section.locked,
      switch: { path: section.switch_path, ...switchState },
      fields: section.fields.map((field) => fieldOut(section, field)),
    };
  });

  const [history] = !tableReady || !main ? [[]] : await sequelize.query(HISTORY_SQL, { replacements: { main: main.id } });
  const historyCounts = await countsOf(history.map((row) => ({ id: Number(row.id), hash: row.hash })));

  return ok("App page", "page", {
    key: page.key,
    name: page.name,
    group: page.group,
    path: page.path,
    draft_token: tokenOf(draft),
    // The app's own page, live and with the saved draft (FRONTEND_BASE_URL is the app's address).
    preview: content.wordingOnly(screen) ? null : previewLinks(process.env.FRONTEND_BASE_URL, page, draft),
    status: draft ? "draft" : live ? "live" : "original",
    live: live ? { version: live.version, note: text(live.note), edit_count: liveEdits.length, stale_count: liveStale.size, published_by_name: live.published_by_name, published_date: wallText(live.published_date) || null } : null,
    draft: draft ? { version: draft.version, revision: draft.revision, note: text(draft.note), edit_count: draftEdits.length, stale_count: draftStale.size, updated_by_name: draft.updated_by_name, updated_date: wallText(draft.updated_date) || null } : null,
    page_fields: pageFields,
    sections,
    changes,
    picture_base: pictureBase(),
    // The live version is 'published'; an earlier one is 'archived', as the Page manager has always named them.
    history: history.map((row) => ({ version: Number(row.version), state: live && Number(row.version) === live.version ? "published" : "archived", note: text(row.note), edit_count: historyCounts.get(Number(row.id)) || 0, published_by_name: nameOf(row.by_first, row.by_last, row.published_by), published_date: wallText(row.published_date) || null })),
    placeholders: content.KNOWN_PLACEHOLDERS.map((name) => `{{${name}}}`),
    uploads_ready: Boolean(mediaDir()) || !mediaLibrary.storageProblem(),
    picture_sizes: pictureSizes,
    ...(content.wordingOnly(screen) ? { wording_only: true } : { builder_layout: state("page/builder_layout", "", false) }),
    table_ready: tableReady,
  });
}

/**
 * Writes the changes as the page's draft: updates the open draft there is, or adds the next version
 * as one - making the page's main row first, in the same transaction, for the page's first draft.
 *
 * @param {{key: string, name: string, path: string}} page - The registry entry of the page.
 * @param {{main: ({id: number}|null), draft: (object|null)}} current - The page's rows, read under its lock.
 * @param {Array<object>} edits - The changes to store.
 * @param {string} note - The admin's note.
 * @param {{id: number}} actor - The signed-in admin.
 * @param {(number|null)} [restoredFrom] - Only for a restore: the id of the version it is made from (null for the file's own words).
 * @returns {Promise<{version: number, token: string}|null>} The draft's version and new token, or null when it changed meanwhile.
 */
async function writeDraft(page, current, edits, note, actor, restoredFrom) {
  const stored = JSON.stringify(edits);
  const values = { content: stored, bytes: Buffer.byteLength(stored, "utf8"), hash: sha256(stored), note: note.slice(0, 255), by: actor.id, now: siteNow() };
  // Known here without asking the database; true for this text even if the write below is refused.
  rememberCount(values.hash, edits.length);
  const restoring = restoredFrom !== undefined;
  const { draft } = current;
  if (draft) {
    const result = await sequelize.query(restoring ? RESTORE_DRAFT_SQL : SAVE_DRAFT_SQL, { replacements: { ...values, id: draft.id, revision: draft.revision, ...(restoring ? { from: restoredFrom } : {}) } });
    if (affectedOf(result) !== 1) return null;
    return { version: draft.version, token: `${draft.version}.${draft.revision + 1}` };
  }
  const where = { key: page.key, slug: page.path.slice(1), name: page.name, now: values.now, by: actor.id };
  return sequelize.transaction(async (transaction) => {
    let main = current.main ? current.main.id : null;
    let version = 1;
    if (main) {
      const [[next]] = await sequelize.query(NEXT_VERSION_SQL, { replacements: { main }, transaction });
      version = Number(next && next.next) || 1;
    } else {
      main = insertIdOf(await sequelize.query(INSERT_MAIN_SQL, { replacements: where, transaction }));
      // Never a version pointing at no page: the transaction is undone instead.
      if (!Number.isInteger(main) || main <= 0) throw new Error(`dtm_page gave no id for the main row of ${page.key}`);
    }
    await sequelize.query(INSERT_DRAFT_SQL, { replacements: { ...values, ...where, main, version, from: restoring ? restoredFrom : null }, transaction });
    return { version, token: `${version}.1` };
  });
}

/**
 * PUT /:key/draft - stores every change the admin wants as the page's draft (nothing is shown in
 * the app until it is published).
 *
 * @param {string} key - The page.
 * @param {{draft_token: string, note: string, edits: Array<{path: string, value: (string|boolean)}>}} body - The checked request.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @returns {Promise<object>} The outcome, with the new draft token.
 */
async function saveDraft(key, body, actor) {
  const page = pageOf(key);
  if (!page) return fail(404, "not_found", UNKNOWN_PAGE);
  const { screen, failure } = await readScreen(page);
  if (failure) return failure;
  const remote = await confirmedPictures(body.edits);
  const checked = content.check(screen, body.edits, { pictureExists: name => remote.has(name) || pictureExists(name) });
  const problems = Object.keys(checked.errors);
  if (problems.length) return fail(400, "validation", "Please check the highlighted fields.", { field: problems[0], errors: checked.errors });
  if (draftTooLarge(checked.edits)) return fail(413, "too_large", TOO_LARGE);

  return withNamedLock(`admin_app_page_${key}`, BUSY, async () => {
    const current = await currentRows(key);
    if (tokenOf(current.draft) !== body.draft_token) return fail(409, "changed", CHANGED);
    let saved;
    try {
      saved = await writeDraft(page, current, checked.edits, body.note || "", actor);
    } catch (error) {
      const refused = doubleRefused(error, page);
      if (!refused) throw error;
      return refused;
    }
    if (!saved) return fail(409, "changed", CHANGED);
    await log.writeActivity({
      user: actor.user,
      logType: "App page draft saved",
      description: `${page.name} (${key}): draft version ${saved.version} saved with ${checked.edits.length} change${checked.edits.length === 1 ? "" : "s"} by admin ${actor.id}`,
      newData: { page: key, version: saved.version, edits: checked.edits.length, note: body.note || "" },
    });
    const cleanedNote = checked.cleaned.length ? CLEANED(checked.cleaned.length) : "";
    return ok(`The draft was saved. The app keeps showing the live words until you publish it.${cleanedNote}`, "page_draft_saved", { draft_token: saved.token, cleaned: checked.cleaned, edit_count: checked.edits.length });
  });
}

/**
 * POST /:key/publish - the draft is frozen as a published version and copied into the page's main
 * row, which is what the app reads; the version shown before stays as it was, as an earlier version.
 * Refused when the page file has changed under the draft's edits.
 *
 * @param {string} key - The page.
 * @param {string} token - The draft the admin reviewed ("<version>.<revision>").
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @returns {Promise<object>} The outcome, with the published version.
 */
async function publish(key, token, actor) {
  const page = pageOf(key);
  if (!page) return fail(404, "not_found", UNKNOWN_PAGE);
  const { screen, failure } = await readScreen(page);
  if (failure) return failure;

  return withNamedLock(`admin_app_page_${key}`, BUSY, async () => {
    const { main, draft } = await currentRows(key);
    if (!draft) return fail(404, "no_draft", "This page has no draft to publish.");
    if (tokenOf(draft) !== token) return fail(409, "changed", CHANGED);
    const edits = content.groupHostEdits(screen, parseEdits(draft.edits));
    const design = edits.find(edit=>edit.path==="page/builder_layout");
    if (design) {const checked=require("./pages.design").checkDesign(design.value,screen,"publish",edits); if(checked.error)return fail(400,"invalid",checked.error);}
    const stale = [...content.staleOf(screen, edits)];
    if (stale.length) {
      const changes = stale.length === 1 ? "1 change no longer fits" : `${stale.length} changes no longer fit`;
      return fail(409, "stale", `The page file changed after this draft was saved, so ${changes}. Open the draft, check ${stale.length === 1 ? "it" : "them"} and save it again.`, { stale });
    }
    const now = siteNow();
    // The main row gets the draft's changes exactly as stored, so its size and SHA-256 match the version's.
    const stored = String(draft.edits);
    const published = await sequelize.transaction(async (transaction) => {
      const frozen = await sequelize.query(FREEZE_SQL, { replacements: { id: draft.id, revision: draft.revision, by: actor.id, now }, transaction });
      const copied =
        affectedOf(frozen) === 1
          ? await sequelize.query(COPY_LIVE_SQL, { replacements: { main: main.id, version: draft.version, content: stored, bytes: Buffer.byteLength(stored, "utf8"), hash: sha256(stored), note: isSet(draft.note) ? String(draft.note) : null, by: actor.id, now }, transaction })
          : null;
      // Under the page lock neither can miss; if one ever does, both are undone together.
      if (!copied || affectedOf(copied) !== 1) throw Object.assign(new Error("draft changed while publishing"), { pageChanged: true });
      return true;
    }).catch((error) => {
      if (error && error.pageChanged) return false;
      throw error;
    });
    if (!published) return fail(409, "changed", CHANGED);
    await log.writeActivity({
      user: actor.user,
      logType: "App page published",
      description: `${page.name} (${key}): version ${Number(draft.version)} published with ${edits.length} change${edits.length === 1 ? "" : "s"} by admin ${actor.id}`,
      newData: { page: key, version: Number(draft.version), edits: edits.length },
    });
    return ok("Published. The app shows the new words the next time the page is opened.", "page_published", { version: Number(draft.version) });
  });
}

/** POST /:key/discard - the draft is thrown away (kept as 'discarded'); the app keeps the live words. */
async function discard(key, token, actor) {
  const page = pageOf(key);
  if (!page) return fail(404, "not_found", UNKNOWN_PAGE);
  return withNamedLock(`admin_app_page_${key}`, BUSY, async () => {
    const { draft } = await currentRows(key);
    if (!draft) return fail(404, "no_draft", "This page has no draft to discard.");
    if (tokenOf(draft) !== token) return fail(409, "changed", CHANGED);
    const result = await sequelize.query(DISCARD_SQL, { replacements: { id: draft.id, revision: draft.revision, by: actor.id, now: siteNow() } });
    if (affectedOf(result) !== 1) return fail(409, "changed", CHANGED);
    await log.writeActivity({ user: actor.user, logType: "App page draft discarded", description: `${page.name} (${key}): draft version ${Number(draft.version)} discarded by admin ${actor.id}`, oldData: { page: key, version: Number(draft.version) } });
    return ok("The draft was discarded. The app keeps showing the live words.", "page_draft_discarded", { draft_token: "none" });
  });
}

/**
 * POST /:key/restore - makes the draft from an earlier version (or from the file's own words, version
 * 0). Edits that no longer fit the page file are left out and counted. Nothing is published.
 *
 * @param {string} key - The page.
 * @param {{draft_token: string, version: number}} body - The checked request.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @returns {Promise<object>} The outcome, with the new draft token.
 */
async function restore(key, body, actor) {
  const page = pageOf(key);
  if (!page) return fail(404, "not_found", UNKNOWN_PAGE);
  const { screen, failure } = await readScreen(page);
  if (failure) return failure;

  return withNamedLock(`admin_app_page_${key}`, BUSY, async () => {
    const current = await currentRows(key);
    if (tokenOf(current.draft) !== body.draft_token) return fail(409, "changed", CHANGED);
    let edits = [];
    let note = "The original words";
    // The version the draft is made from; the file's own words are no version.
    let sourceId = null;
    if (body.version > 0) {
      const [rows] = current.main ? await sequelize.query(RESTORE_SOURCE_SQL, { replacements: { main: current.main.id, version: body.version } }) : [[]];
      if (!rows.length) return fail(404, "not_found", "That version can't be found.");
      edits = content.groupHostEdits(screen, parseEdits(rows[0].edits));
      note = `Restored from version ${body.version}`;
      sourceId = Number(rows[0].id);
    }
    const stale = content.staleOf(screen, edits);
    // Every part of an edit is kept: an HTML edit's plain words are what an older app shows.
    const kept = edits.filter((edit) => !stale.has(edit.path));
    let saved;
    try {
      saved = await writeDraft(page, current, kept, note, actor, sourceId);
    } catch (error) {
      const refused = doubleRefused(error, page);
      if (!refused) throw error;
      return refused;
    }
    if (!saved) return fail(409, "changed", CHANGED);
    await log.writeActivity({ user: actor.user, logType: "App page draft restored", description: `${page.name} (${key}): draft version ${saved.version} made from ${body.version ? `version ${body.version}` : "the original words"} by admin ${actor.id}`, newData: { page: key, from: body.version, edits: kept.length, left_out: stale.size } });
    const from = body.version ? `version ${body.version}` : "the original words";
    const leftOut = stale.size ? ` ${stale.size} change${stale.size === 1 ? "" : "s"} no longer fit the page and ${stale.size === 1 ? "was" : "were"} left out.` : "";
    return ok(`A draft was made from ${from}.${leftOut} Check it, then publish it.`, "page_draft_restored", { draft_token: saved.token, edit_count: kept.length, left_out: stale.size });
  });
}

/**
 * Finds the picture an upload is for: a picture of the page, or the picture of an entry of a list
 * ("<list path>/<entry of the page file>/<key>" - a new entry names the entry it was copied from,
 * so its picture is shaped like that one).
 *
 * @param {object} screen - The page as its file holds it.
 * @param {string} fieldPath - The picture's path.
 * @returns {{label: string, value: string, locked: boolean, icon?: boolean}|null} The picture's name in the page file, or null.
 */
function pictureField(screen, fieldPath) {
  const fields = content.inventory(screen).sections.flatMap((section) => section.fields);
  const direct = fields.find((field) => field.path === fieldPath);
  if (direct) return direct.kind === "picture" ? { label: direct.label, value: direct.value, locked: direct.locked } : null;
  for (const list of fields) {
    if (list.kind !== "list" || list.of !== "object" || !fieldPath.startsWith(`${list.path}/`)) continue;
    const [index, key, ...rest] = fieldPath.slice(list.path.length + 1).split("/");
    const spec = rest.length === 0 && /^\d{1,5}$/.test(index || "") ? list.keys.find((k) => k.key === key && k.kind === "picture") : null;
    if (spec && key === "icon_url" && list.value[index] && list.keys.some(item => item.kind === "icon")) {
      return { label: `${list.entry} ${Number(index) + 1} · Icon`, value: "", icon: true, locked: Boolean(list.locked || spec.locked) };
    }
    const value = spec ? content.valueAt(screen, fieldPath) : content.MISSING;
    if (!spec || typeof value !== "string") return null;
    return { label: `${list.entry} ${Number(index) + 1} · ${spec.label}`, value, locked: Boolean(list.locked || spec.locked) };
  }
  return null;
}

/**
 * POST /:key/picture - a new picture for one picture of the page, cropped to the shape and size of
 * the original (the app's layout was made for it) and stored as WEBP in app-images/pages. Nothing
 * is saved in the draft: the editor puts the returned name into the draft.
 *
 * @param {string} key - The page.
 * @param {string} fieldPath - The picture's path in the page.
 * @param {{originalname: string, buffer: Buffer}} file - The upload held in memory.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @returns {Promise<object>} The outcome, with the picture's name and address.
 */
async function picture(key, fieldPath, file, actor) {
  const page = pageOf(key);
  if (!page) return fail(404, "not_found", UNKNOWN_PAGE);
  const dir = picturesDir();
  if (!dir && mediaLibrary.storageProblem()) return fail(503, "uploads_not_set_up", UPLOADS_NOT_SET_UP);
  const { screen, failure, pictureSizes } = await readScreen(page);
  if (failure) return failure;

  const field = pictureField(screen, fieldPath);
  if (!field) return fail(400, "path", "That part of the page is not a picture that can be changed here.");
  if (field.locked) return fail(400, "path", "This picture can't be changed without an app release.");
  if (!file || !file.buffer || !file.buffer.length) return fail(400, "file", "Please choose a picture to upload.");

  const originalName = field.value;
  // The app draws icons in a small square. Preserve transparent margins at high pixel densities.
  let original = field.icon ? { width: 96, height: 96 } : pictureSizes?.[originalName];
  const useLibrary = !mediaLibrary.storageProblem();
  try {
    if (!original && dir) {
    if (!SHIPPED_PICTURE.test(originalName) || originalName.includes("..")) throw new Error("not a picture name");
    // Read into memory first: sharp opening the file itself keeps it locked on Windows.
    original = await sharp(await fs.readFile(path.join(dir, originalName))).metadata();
    }
    if (!original?.width || !original.height) throw new Error("no size");
  } catch {
    if (!useLibrary) return fail(409, "original_missing", `The original picture for this place (${originalName}) is not on the server, so the new one can't be shaped to fit it.`);
    original = null;
  }

  const uploaded = text(file.originalname).replace(/^.*[\\/]/, "");
  if (/\.(?:php\d?|phtml|js|html?|svg|exe|bat|cmd|sh|ps1)\./i.test(uploaded)) return fail(400, "file", "That file name is not allowed.");
  if (!IMAGE_TYPES.has(path.extname(uploaded).toLowerCase())) return fail(400, "file", "Only JPG, PNG or WEBP pictures are allowed.");

  let data;
  try {
    if (file.buffer.length > IMAGE_MAX_BYTES) return fail(400, "file", "Choose a picture under 5 MB.");
    const meta = await sharp(file.buffer, {limitInputPixels: 40_000_000}).rotate().metadata();
    if (!["jpeg", "png", "webp"].includes(meta.format)) return fail(400, "file", "Only JPG, PNG or WEBP pictures are allowed.");
    // EXIF orientations 5-8 turn the picture a quarter: its width and height swap.
    const turned = Number(meta.orientation) >= 5;
    const width = turned ? meta.height : meta.width;
    const height = turned ? meta.width : meta.height;
    if (!width || !height) throw new Error("Missing image dimensions");
    original ??= { width, height };
    const minWidth = Math.ceil(original.width / 2);
    const minHeight = Math.ceil(original.height / 2);
    if (!field.icon && (width < minWidth || height < minHeight)) {
      return fail(400, "file", `This picture is too small for this place: it needs to be at least ${minWidth} × ${minHeight} pixels (the original is ${original.width} × ${original.height}).`);
    }
    // Re-encoded, so what is stored is a picture and nothing else, in exactly the original's size.
    const resize = field.icon
      ? { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } }
      : { fit: "cover", position: sharp.strategy.attention };
    data = await sharp(file.buffer, { limitInputPixels: 40_000_000 }).rotate()
      .resize(original.width, original.height, resize).webp({ quality: field.icon ? 92 : 82 }).toBuffer();
  } catch {
    return fail(400, "file", "That file is not a valid picture. Please upload a JPG, PNG or WEBP picture.");
  }

  if (useLibrary) {
    const stored = await mediaLibrary.upload({ originalname: "picture.webp", buffer: data }, { title: page.name + " · " + field.label }, actor);
    if (stored.status !== "1") return stored;
    return ok("The picture was uploaded. Save the draft to keep it.", "page_picture", { value: stored.data.url, url: stored.data.url, width: original.width, height: original.height });
  }
  const hash = crypto.createHash("sha256").update(data).digest("hex").slice(0, 12);
  const value = `pages/${key.replace(/_/g, "-")}-${hash}.webp`;
  const folder = path.join(dir, "pages");
  const target = path.join(dir, value);
  /* The name is built here from safe characters only; this is the last check that it stays inside the folder. */
  if (path.dirname(target) !== folder) return fail(400, "file", "That file name is not allowed.");
  await fs.mkdir(folder, { recursive: true });
  try {
    await fs.writeFile(target, data, { flag: "wx" });
  } catch (error) {
    // The same picture uploaded again: the name is its content's fingerprint, so the file is already right.
    if (error.code !== "EEXIST") throw error;
  }
  await log.writeActivity({ user: actor.user, logType: "App page picture uploaded", description: `${page.name} (${key}): ${value} uploaded for ${field.label} by admin ${actor.id}`, newData: { page: key, path: fieldPath, file: value } });
  return ok("The picture was uploaded. Save the draft to keep it.", "page_picture", { value, url: pictureUrl(value), width: original.width, height: original.height });
}

/**
 * Reads a previous publication for a registered screen without reading its private draft.
 *
 * @param {string} key - Registered screen key.
 * @param {number} version - Positive publication number.
 * @returns {Promise<object>} Verified field edits or a safe error.
 */
async function previewRevision(key, version) {
  const page = pageOf(key);
  if (!page) return fail(404, "not_found", UNKNOWN_PAGE);
  const [[row]] = await sequelize.query(PREVIEW_REVISION_SQL, { replacements: { entry: entryOf(key), version } });
  if (!row) return fail(404, "not_found", "That published version could not be found.");
  if (sha256(String(row.edits)) !== row.hash) return fail(409, "damaged", "This version could not be verified. Try another version.");
  const { screen, failure } = await readScreen(page);
  if (failure) return failure;
  return ok("Page version loaded.", "page_version", { version, content: content.groupHostEdits(screen, parseEdits(row.edits)) });
}

module.exports = {
  previewRevision: unlessTableMissing(previewRevision),
  list,
  one,
  saveDraft: unlessTableMissing(saveDraft),
  publish: unlessTableMissing(publish),
  discard: unlessTableMissing(discard),
  restore: unlessTableMissing(restore),
  picture,
  IMAGE_MAX_BYTES,
  DRAFT_MAX_BYTES,
  draftTooLarge,
  readScreen,
  pictureBase: () => baseUrl() ? `${baseUrl()}/media/app-images/` : null,
};
