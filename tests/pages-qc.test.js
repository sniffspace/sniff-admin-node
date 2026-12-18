// Page manager (owner, 2026-12-08): the owner asked for a way to change the app's page content that
// needs no new release of the app. Draft -> review -> publish for 21 app content pages: rights, the page
// file read from sniff-node's /api/page-source (a fetch stub here), every write's exact SQL against an in-memory dtm_page,
// two admins never overwriting each other, edits that no longer fit the file, and pictures shaped
// to the original. SQL is stubbed; files go to temp folders; nothing is sent anywhere.
// P1.5 (9 Dec 2026): dtm_app_page_content is gone; the Page manager keeps its pages in dtm_page the
// way WordPress keeps posts - one main row per page carrying the live version, and one row per
// version pointing to it - so the fake below fills in main_entry, page_address and open_draft_of and
// refuses a double through the same four unique keys the database has.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const request = require("supertest");
const sharp = require("sharp");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const { sequelize } = require("../src/bootstrap/database");
const content = require("../src/modules/pages/pages.content");
const { PAGES } = require("../src/modules/pages/pages.registry");
const fakeDb = require("./_fake-db");
const { DatabaseError, UniqueConstraintError } = require("sequelize");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 9, name: "Bookings only", access_level: "admin", access_type: "selected" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "Admin", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });

const ABOUT = () => ({
  screen: "about",
  version: 1,
  seo: { title: "About Us | Sniffspace" },
  sections: [
    { id: "hero_section", type: "hero_copy", enabled: true, data: { kicker: "Safe • Secure", title: "About Us", description: "Find your **space**.", desktop_background_image: "about-us-banner.webp", url: "/about-us" } },
    { id: "body_section", enabled: true, data: { description: "We connect dog owners with private spaces.", blocks: [{ type: "heading", text: "1. About" }, { type: "paragraph", text: "Write to us." }] } },
    { id: "steps_section", type: "instruction_steps_section", enabled: true, data: { steps: [{ title: "Open the map", image: "map1.webp" }] } },
  ],
});

let db;
// dtm_page as the Page manager uses it: main rows (kind 'page') and their versions (kind 'revision').
let pageRows;
let sqls;
// sniff-node's /api/page-source, stood in for by a fetch stub (nothing leaves the process): the
// screens it holds, how it answers ('ok', 'down' = unreachable, 'old' = a sniff-node without the
// reader, 'bad' = another page), and what it was asked.
const BASE = "http://sniff-node.test.invalid";
let sources;
let sourceMode;
let sourceHits;
let mediaDir;
let lockFree;
// True while the page builder's columns are not on this database's dtm_page (its SQL not run yet).
let missingColumns;
// A database fault every dtm_page statement meets (null = none).
let fault;
// A database fault only the statements matching this meet (null = none): a write that fails half-way.
let failOn;
const saved = {};

/* The admins the joins name: the same people the sign-in stand-in knows (dtm_user's first and last name). */
const PEOPLE = new Map([[1, { firstname: "F1", lastname: "Admin" }], [5, { firstname: "F5", lastname: "Admin" }]]);
const NOW = () => "2026-12-08 10:00:00";
const sha256 = (value) => crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
/* The three columns the database fills in itself (page-builder-tables-2026-12-09.sql). */
const mainEntryOf = (row) => (row.parent_id === null && !["old_page", "revision"].includes(row.kind) && row.entry_key !== null ? `${row.kind}:${row.entry_key}` : null);
const pageAddressOf = (row) => (row.parent_id === null && row.kind === "page" ? row.slug : null);
const openDraftOf = (row) => (row.kind === "revision" && row.state === "draft" ? row.parent_id : null);
const UNIQUE_KEYS = [
  ["uq_page_main_entry", mainEntryOf],
  ["uq_page_address", pageAddressOf],
  ["uq_page_version", (row) => (row.parent_id === null ? null : `${row.parent_id}-${row.version_no}`)],
  ["uq_page_open_draft", openDraftOf],
];
/**
 * Refuses a row that would break one of dtm_page's unique keys, with the error mysql2 gives,
 * wrapped the way Sequelize wraps it.
 *
 * @param {object} candidate - The row about to be written.
 * @returns {void}
 */
function refuseDouble(candidate) {
  for (const [name, keyOf] of UNIQUE_KEYS) {
    const value = keyOf(candidate);
    if (value === null || !pageRows.some((row) => row !== candidate && keyOf(row) === value)) continue;
    const sqlMessage = `Duplicate entry '${value}' for key 'dtm_page.${name}'`;
    throw new UniqueConstraintError({ message: "Validation error", parent: Object.assign(new Error(sqlMessage), { code: "ER_DUP_ENTRY", errno: 1062, sqlMessage }) });
  }
}
/** What IF(JSON_VALID(c), JSON_LENGTH(c), 0) gives for a stored list of changes. */
const lengthOf = (stored) => {
  try {
    const value = JSON.parse(stored);
    return Array.isArray(value) ? value.length : 0;
  } catch {
    return 0;
  }
};
/** The first and last name a LEFT JOIN of dtm_user gives under two aliases. */
const namesOf = (id, prefix) => ({ [`${prefix}_first`]: PEOPLE.has(id) ? PEOPLE.get(id).firstname : null, [`${prefix}_last`]: PEOPLE.has(id) ? PEOPLE.get(id).lastname : null });
const nextId = () => Math.max(0, ...pageRows.map((row) => row.id)) + 1;
const changed = (row) => [{ affectedRows: row ? 1 : 0 }, { affectedRows: row ? 1 : 0 }];

/* A tiny dtm_page: just the statements the Page manager runs, matched by their text. */
function runSql(text, r) {
  if (fault && /\bdtm_page\b/.test(text)) throw fault;
  if (failOn && failOn.test(text)) throw new DatabaseError(Object.assign(new Error("Lock wait timeout exceeded; try restarting transaction"), { code: "ER_LOCK_WAIT_TIMEOUT", errno: 1205 }));
  if (missingColumns && /\bdtm_page\b/.test(text)) {
    // What MySQL answers while the page builder's columns are not there yet (Sequelize wraps it so).
    const named = /\b(?:([a-z])\.)?(kind|entry_key|main_entry|open_draft_of|version_no|lock_version|content_type)\b/.exec(text);
    const column = named ? `${named[1] ? `${named[1]}.` : ""}${named[2]}` : "kind";
    throw new DatabaseError(Object.assign(new Error(`Unknown column '${column}' in 'field list'`), { code: "ER_BAD_FIELD_ERROR", errno: 1054, sql: text }));
  }
  if (text.includes("GET_LOCK")) return [[{ got: lockFree ? 1 : 0 }], []];
  if (text.includes("RELEASE_LOCK")) return [[{ released: 1 }], []];
  const mainOf = (entry) => pageRows.find((row) => mainEntryOf(row) === entry);
  const draftOf = (main) => pageRows.find((row) => openDraftOf(row) === main.id) || null;
  if (text.startsWith("SELECT m.id AS main_id,")) {
    const main = mainOf(r.entry);
    if (!main) return [[], []];
    const draft = draftOf(main);
    return [[{
      main_id: main.id, main_state: main.state, live_version: main.version_no, live_edits: main.content, live_note: main.note, live_by: main.published_by, live_published_date: main.published_date, ...namesOf(main.published_by, "live_by"),
      draft_id: draft && draft.id, draft_version: draft && draft.version_no, draft_revision: draft && draft.lock_version, draft_edits: draft && draft.content, draft_note: draft && draft.note, draft_by: draft && draft.updated_by, draft_updated_date: draft && draft.updated_date, ...namesOf(draft && draft.updated_by, "draft_by"),
    }], []];
  }
  if (text.startsWith("SELECT v.content AS edits, v.content_hash AS hash FROM dtm_page m")) {
    assert.match(text, /m.main_entry=:entry AND m.content_type='edits' AND m.deleted_date IS NULL/);
    assert.match(text, /v.parent_id=m.id AND v.kind='revision' AND v.state='published' AND v.version_no=:version/);
    const main = pageRows.find(item => mainEntryOf(item) === r.entry);
    return [pageRows.filter(v => main && v.parent_id === main.id && v.kind === "revision" && v.state === "published" && v.version_no === r.version)
      .map(v => ({ edits: v.content, hash: v.content_hash })), []];
  }
  if(text.startsWith("WITH registered AS")){
    const seen=runSql("SELECT m.entry_key AS screen_key,",{entries:PAGES.map(p=>"page:"+p.key)})[0];
    const rows=PAGES.map((page,position)=>({...seen.find(x=>x.screen_key===page.key),screen_key:page.key,page_name:page.name,page_path:page.path,page_group:page.group,editor:"native",position}));
    // Owner, 18 Dec 2026: every word (:like0, :like1, ...) must be found, each in the key, the name or the address.
    const words=Object.keys(r).filter(k=>/^like\d+$/.test(k)).map(k=>r[k].slice(1,-1).replace(/\\([\\_%])/g,"$1").toLowerCase());
    const filtered=rows.filter(row=>(!r.group||row.page_group===r.group)&&words.every(word=>[row.screen_key,row.page_name,row.page_path].some(v=>v.toLowerCase().includes(word)))&&
      (!text.includes("WHERE (draft_id IS NOT NULL")||Boolean(row.draft_id))&&(!text.includes("WHERE (main_state = 'published'")||row.main_state==="published")&&(!text.includes("WHERE (draft_id IS NULL")||(!row.draft_id&&!row.live_version)));
    if(text.includes("SELECT COUNT(*) AS total FROM page_directory"))return [[{total:filtered.length}],[]];
    const match=text.match(/ORDER BY (\w+) IS NULL, \1 (ASC|DESC)/i);const col=match?.[1]||"position";
    const pick=row=>col==="status_rank"?(row.draft_id?0:row.main_state==="published"?1:2):row[col];
    filtered.sort((a,b)=>{const x=pick(a),y=pick(b);if(x==null||y==null)return x==null?(y==null?0:1):-1;const order=typeof x==="number"?x-y:String(x).localeCompare(String(y));return (match?.[2]==="DESC"?-order:order)||a.position-b.position;});
    return [filtered.slice(r.offset,r.offset+r.limit).map(row=>({...row,directory_total:filtered.length})),[]];
  }
  if (text.startsWith("SELECT m.entry_key AS screen_key,")) {
    return [r.entries.map(mainOf).filter(Boolean).map((main) => {
      const draft = draftOf(main);
      return {
        screen_key: main.entry_key, main_id: main.id, main_state: main.state, live_version: main.version_no, live_hash: main.content_hash, live_by: main.published_by, live_published_date: main.published_date, ...namesOf(main.published_by, "live_by"),
        draft_id: draft && draft.id, draft_version: draft && draft.version_no, draft_hash: draft && draft.content_hash, draft_by: draft && draft.updated_by, draft_updated_date: draft && draft.updated_date, ...namesOf(draft && draft.updated_by, "draft_by"),
      };
    }), []];
  }
  if (text.startsWith("SELECT v.version_no AS version, v.note,")) {
    const rows = pageRows.filter((row) => row.parent_id === r.main && row.kind === "revision" && row.state === "published").sort((a, b) => b.version_no - a.version_no).slice(0, 30);
    return [rows.map((row) => ({ version: row.version_no, note: row.note, id: row.id, hash: row.content_hash, published_by: row.published_by, published_date: row.published_date, ...namesOf(row.published_by, "by") })), []];
  }
  if (text.startsWith("SELECT id, content_hash AS hash, IF(JSON_VALID(content), JSON_LENGTH(content), 0) AS edit_count FROM dtm_page WHERE id IN (:ids)")) {
    return [pageRows.filter((row) => r.ids.includes(row.id)).map((row) => ({ id: row.id, hash: row.content_hash, edit_count: lengthOf(row.content) })), []];
  }
  if (text.startsWith("SELECT id, version_no AS version, content AS edits FROM dtm_page WHERE parent_id = :main AND version_no = :version")) {
    return [pageRows.filter((row) => row.parent_id === r.main && row.version_no === r.version && row.kind === "revision" && row.state === "published").map((row) => ({ id: row.id, version: row.version_no, edits: row.content })), []];
  }
  if (text.startsWith("SELECT COALESCE(MAX(version_no), 0) + 1 AS next FROM dtm_page WHERE parent_id = :main")) {
    return [[{ next: Math.max(0, ...pageRows.filter((row) => row.parent_id === r.main).map((row) => row.version_no)) + 1 }], []];
  }
  if (text.startsWith("INSERT INTO dtm_page (")) {
    const main = text.includes("VALUES ('page',");
    const row = {
      id: nextId(), kind: main ? "page" : "revision", entry_key: r.key, parent_id: main ? null : r.main, slug: r.slug, name: r.name, state: main ? "unpublished" : "draft", version_no: main ? 0 : r.version, lock_version: main ? 0 : 1, content_type: "edits", schema_version: 1,
      content: main ? null : r.content, content_bytes: main ? 0 : r.bytes, content_hash: main ? null : r.hash, note: main ? null : r.note, restored_from_id: main ? null : r.from, user_id: r.by, created_date: r.now, updated_date: r.now, updated_by: r.by, published_by: null, published_date: null,
    };
    refuseDouble(row);
    pageRows.push(row);
    return [row.id, 1];
  }
  if (text.startsWith("UPDATE dtm_page SET content = :content,")) {
    const row = pageRows.find((x) => x.id === r.id && x.kind === "revision" && x.state === "draft" && x.lock_version === r.revision);
    if (row) Object.assign(row, { content: r.content, content_bytes: r.bytes, content_hash: r.hash, note: r.note, lock_version: row.lock_version + 1, updated_by: r.by, updated_date: r.now }, text.includes("restored_from_id = :from") ? { restored_from_id: r.from } : {});
    return changed(row);
  }
  if (text.startsWith("UPDATE dtm_page SET state = 'published', published_by = :by")) {
    const row = pageRows.find((x) => x.id === r.id && x.kind === "revision" && x.state === "draft" && x.lock_version === r.revision);
    if (row) Object.assign(row, { state: "published", published_by: r.by, published_date: r.now });
    return changed(row);
  }
  if (text.startsWith("UPDATE dtm_page SET state = 'published', version_no = :version")) {
    const row = pageRows.find((x) => x.id === r.main && x.kind === "page" && x.parent_id === null);
    if (row) Object.assign(row, { state: "published", version_no: r.version, content: r.content, content_bytes: r.bytes, content_hash: r.hash, note: r.note, published_by: r.by, published_date: r.now, updated_by: r.by, updated_date: r.now, lock_version: row.lock_version + 1 });
    return changed(row);
  }
  if (text.startsWith("UPDATE dtm_page SET state = 'discarded'")) {
    const row = pageRows.find((x) => x.id === r.id && x.kind === "revision" && x.state === "draft" && x.lock_version === r.revision);
    if (row) Object.assign(row, { state: "discarded", updated_by: r.by, updated_date: r.now });
    return changed(row);
  }
  return [[], []];
}

beforeEach(async () => {
  authHelper.resetLockouts();
  sqls = [];
  pageRows = [];
  lockFree = true;
  missingColumns = false;
  fault = null;
  failOn = null;
  sources = new Map([["about", ABOUT()]]);
  sourceMode = "ok";
  sourceHits = [];
  saved.fetch = global.fetch;
  global.fetch = async (url) => {
    const address = String(url);
    // Anything but the stand-in sniff-node fails as the shared test setup makes every request fail.
    if (!address.startsWith(`${BASE}/`)) return saved.fetch(url);
    const asked = address.slice(BASE.length);
    sourceHits.push(asked);
    if (sourceMode === "down") throw new TypeError("fetch failed");
    const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    const key = /^\/api\/page-source\/([a-z][a-z0-9_]*)$/.exec(asked)?.[1];
    if (sourceMode === "old" || !key) return answer(404, { success: "0", message: "Not found", type: "not_found", data: null });
    if (sourceMode === "bad") return answer(200, { success: "1", type: "page_source", data: { key, screen: { screen: "other", sections: [] } } });
    if (!sources.has(key)) return answer(404, { success: "0", message: "That page is not in the app's content.", type: "page_source", data: null });
    return answer(200, { success: "1", message: "Page source fetched successfully", type: "page_source", data: { key, screen: sources.get(key) } });
  };
  mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "pages-media-"));
  fs.mkdirSync(path.join(mediaDir, "app-images"), { recursive: true });
  await sharp({ create: { width: 1440, height: 750, channels: 3, background: "#2e7d32" } }).webp().toFile(path.join(mediaDir, "app-images", "about-us-banner.webp"));
  Object.assign(saved, { query: sequelize.query, transaction: sequelize.transaction, check: laravel.checkEmailPassword, media: process.env.APP_MEDIA_DIR, base: process.env.LIVE_BACKEND_BASE_URL, own: process.env.BACKEND_BASE_URL });
  process.env.APP_MEDIA_DIR = mediaDir;
  process.env.LIVE_BACKEND_BASE_URL = `${BASE}/`;
  process.env.BACKEND_BASE_URL = "http://localhost:3004";
  // A failed transaction leaves the table as it was, as the database does.
  sequelize.transaction = async (work) => {
    if (typeof work !== "function") return { commit: async () => {}, rollback: async () => {} };
    const before = pageRows.map((row) => ({ ...row }));
    try {
      return await work({ fake: true });
    } catch (error) {
      pageRows = before;
      throw error;
    }
  };
  sequelize.query = async (sql, options = {}) => {
    const text = String(sql).replace(/\s+/g, " ").trim();
    sqls.push({ sql: text, replacements: options.replacements || {}, transaction: Boolean(options.transaction) });
    return runSql(text, options.replacements || {});
  };
  db = fakeDb.install({ Roll: ROLES, ModuleAction: [], RollAction: [], User: [person(1, 1), person(5, 9)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  global.fetch = saved.fetch;
  sequelize.query = saved.query;
  sequelize.transaction = saved.transaction;
  laravel.checkEmailPassword = saved.check;
  for (const [key, name] of [["media", "APP_MEDIA_DIR"], ["base", "LIVE_BACKEND_BASE_URL"], ["own", "BACKEND_BASE_URL"]]) {
    if (saved[key] === undefined) delete process.env[name];
    else process.env[name] = saved[key];
  }
  fs.rmSync(mediaDir, { recursive: true, force: true });
});

const as = async (id) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  const auth = (r) => r.set("Authorization", `Bearer ${token}`);
  return { get: (url) => auth(request(app).get(url)), post: (url) => auth(request(app).post(url)), put: (url) => auth(request(app).put(url)) };
};
const TITLE = "sections/hero_section/data/title";
const PARAGRAPH = "sections/body_section/data/description";
const BLOCKS = "sections/body_section/data/blocks";
const STEPS = "sections/steps_section/data/steps";
const CARDS = "sections/value_section/data/cards";
const ROWS = "sections/story_rows_section/data/rows";
/* The About page with a list of cards and a list of rows with pictures, as the real page has. */
const WITH_LISTS = () => {
  const page = ABOUT();
  page.mobile_header_title = "About";
  page.sections.push({ id: "value_section", enabled: true, data: { cards: [{ title: "Vision", body: "To create parks." }, { title: "Mission", body: "To connect dogs." }] } });
  page.sections.push({ id: "story_rows_section", enabled: true, data: { rows: [{ title: "Myth", image: "about-myth.webp", body: ["One.", "Two."] }, { title: "Truth", image: "about-truth.webp", body: "Three." }] } });
  return page;
};
const fieldOf = (page, p) => page.sections.flatMap((s) => s.fields).find((f) => f.path === p);
const saveDraft = (admin, edits, token = "none", note = "") => admin.put("/api/pages/about/draft").send({ draft_token: token, note, edits });
const written = (start) => sqls.filter((s) => s.sql.startsWith(start));
/* The INSERTs that add a version (the first save of a page also adds its main row first). */
const draftInserts = () => written("INSERT INTO dtm_page").filter((s) => s.sql.includes("VALUES ('revision',"));
/* dtm_page's older columns: NOT NULL with no default, so every INSERT must fill each one (design 9.2). */
const OLDER_REQUIRED = ["slug", "name", "description", "image_name", "image_title", "image_alt", "gallery_image", "meta_title", "meta_description", "meta_keyword", "sort_order", "status", "created_date", "updated_date", "user_id", "image2"];

/**
 * Puts one version of a page in the fake dtm_page as the Page manager leaves it: the page's main row
 * (made with its first version), the version row, and - for a published version - the main row
 * carrying it as the live one.
 *
 * @param {{key?: string, version: number, state: string, revision?: number, edits?: (Array|string), note?: string, by?: number, date?: string}} version - The version.
 * @returns {object} The version row.
 */
function seed({ key = "about", version, state, revision = 1, edits = [], note = "", by = 1, date = NOW() }) {
  const page = PAGES.find((entry) => entry.key === key);
  let main = pageRows.find((row) => mainEntryOf(row) === `page:${key}`);
  if (!main) {
    main = { id: nextId(), kind: "page", entry_key: key, parent_id: null, slug: page.path.slice(1), name: page.name, state: "unpublished", version_no: 0, lock_version: 0, content_type: "edits", schema_version: 1, content: null, content_bytes: 0, content_hash: null, note: null, restored_from_id: null, user_id: by, created_date: date, updated_date: date, updated_by: by, published_by: null, published_date: null };
    pageRows.push(main);
  }
  const stored = typeof edits === "string" ? edits : JSON.stringify(edits);
  const published = state === "published";
  const row = { id: nextId(), kind: "revision", entry_key: key, parent_id: main.id, slug: main.slug, name: main.name, state, version_no: version, lock_version: revision, content_type: "edits", schema_version: 1, content: stored, content_bytes: Buffer.byteLength(stored), content_hash: sha256(stored), note, restored_from_id: null, user_id: by, created_date: date, updated_date: date, updated_by: by, published_by: published ? by : null, published_date: published ? date : null };
  pageRows.push(row);
  if (published && version >= main.version_no) Object.assign(main, { state: "published", version_no: version, content: stored, content_bytes: row.content_bytes, content_hash: row.content_hash, note, published_by: by, published_date: date, updated_by: by, updated_date: date });
  return row;
}

/**
 * A page's versions as the old table showed them: the live one 'published', an earlier published
 * one 'archived', and drafts as they are.
 *
 * @param {string} [key] - The page.
 * @returns {Array<{id: number, version: number, state: string, revision: number, edits: string, note: string, restored_from_id: (number|null)}>} Oldest first.
 */
function versions(key = "about") {
  const main = pageRows.find((row) => mainEntryOf(row) === `page:${key}`);
  if (!main) return [];
  const live = (row) => main.state === "published" && main.version_no === row.version_no;
  return pageRows
    .filter((row) => row.parent_id === main.id)
    .sort((a, b) => a.id - b.id)
    .map((row) => ({ id: row.id, version: row.version_no, state: row.state === "published" && !live(row) ? "archived" : row.state, revision: row.lock_version, edits: row.content, note: row.note, restored_from_id: row.restored_from_id }));
}

test("rights: signed out 401; a role without the Page manager 403 on every route; an administrator gets in", async () => {
  assert.equal((await request(app).get("/api/pages")).status, 401);
  const other = await as(5);
  assert.equal((await other.get("/api/pages")).status, 403);
  assert.equal((await other.get("/api/pages/about")).status, 403);
  assert.equal((await saveDraft(other, [])).status, 403);
  assert.equal((await other.post("/api/pages/about/publish").send({ draft_token: "1.1" })).status, 403);
  assert.equal((await other.post("/api/pages/about/discard").send({ draft_token: "1.1" })).status, 403);
  assert.equal((await other.post("/api/pages/about/restore").send({ draft_token: "none", version: 0 })).status, 403);
  assert.equal((await other.post("/api/pages/about/picture").field("path", TITLE).attach("file", Buffer.from("x"), "a.jpg")).status, 403);
  assert.equal(pageRows.length, 0);
  assert.equal((await (await as(1)).get("/api/pages")).status, 200);
});

test("the list: all 32 pages in three groups, with what is live and what is waiting as a draft", async () => {
  seed({ version: 1, state: "published", revision: 2, edits: [{ path: TITLE, value: "x", was: "y" }] });
  seed({ version: 2, state: "draft", revision: 3, edits: [] });
  const res = await (await as(1)).get("/api/pages?per_page=50");
  assert.equal(res.status, 200);
  assert.equal(res.body.data.rows.length, 32);
  assert.equal(res.body.data.content_ready, true);
  const about = res.body.data.rows.find((r) => r.key === "about");
  assert.deepEqual([about.id, about.name, about.group, about.path, about.status], [1, "About Us", "Content pages", "/about-us", "draft"]);
  assert.deepEqual(res.body.data.rows.map((r) => r.id), Array.from({ length: 32 }, (_, i) => i + 1), "every row carries its registry number as its id");
  assert.deepEqual(about.live, { version: 1, edit_count: 1, published_by_name: "F1 Admin", published_date: NOW() });
  assert.deepEqual(about.draft, { version: 2, edit_count: 0, updated_by_name: "F1 Admin", updated_date: NOW() });
  const terms = res.body.data.rows.find((r) => r.key === "terms_of_service");
  assert.equal(terms.live, null);
  assert.equal(terms.draft, null);
  const query = written("WITH registered AS").find(read => read.sql.includes("SELECT * FROM page_directory"));
  assert.match(query.sql, /LEFT JOIN dtm_page d ON d\.open_draft_of=m\.id/);
  assert.deepEqual(PAGES.map((_, index) => query.replacements["k" + index]), PAGES.map(page => page.key));
  assert.doesNotMatch(query.sql, /\b[md]\.content AS/);
});

test("the list sorts, filters and searches on the server: every column, empty values last, the total follows the filter", async () => {
  seed({ version: 1, state: "published", edits: [{ path: TITLE, value: "x", was: "y" }], date: "2026-12-01 09:00:00" });
  seed({ key: "host_acknowledgement", version: 1, state: "draft", edits: [], by: 5, date: "2026-12-05 09:00:00" });
  seed({ key: "terms_of_service", version: 2, state: "published", edits: [{ path: "p", value: "x", was: "y" }], date: "2026-12-03 09:00:00" });
  const admin = await as(1);
  const keys = async (query) => (await admin.get(`/api/pages${query}`)).body.data.rows.map((r) => r.key);
  assert.deepEqual((await keys("?sort=published_date&order=desc")).slice(0, 3), ["terms_of_service", "about", "our_pack"], "newest first, pages never published after them in list order");
  assert.deepEqual((await keys("?sort=published_date&order=asc")).slice(0, 3), ["about", "terms_of_service", "our_pack"], "empty values stay last when the order flips");
  assert.deepEqual((await keys("?sort=status&order=asc")).slice(0, 3), ["host_acknowledgement", "about", "terms_of_service"], "draft waiting, then changed, then the original words");
  assert.deepEqual((await keys("?sort=name&order=asc")).slice(0, 2), ["about", "become_host"]);
  const drafts = (await admin.get("/api/pages?status=draft")).body.data;
  assert.deepEqual([drafts.total, drafts.rows.map((r) => r.key)], [1, ["host_acknowledgement"]]);
  assert.equal((await admin.get("/api/pages?status=live")).body.data.total, 2);
  assert.equal((await admin.get("/api/pages?status=original")).body.data.total, 29);
  assert.equal((await admin.get("/api/pages?group=legal")).body.data.total, 11);
  assert.equal((await admin.get("/api/pages?group=content")).body.data.total, 10);
  assert.deepEqual(await keys("?search=acknowledgement"), ["guest_acknowledgement", "host_acknowledgement"]);
  assert.deepEqual(await keys("?search=waiver"), [], "the Dog Waiver and the old combined page are not edited here (8 Dec 2026)");
  assert.deepEqual(await keys("?search=%2Fnews-room"), ["media"]);
  const second = (await admin.get("/api/pages?per_page=10&page=3")).body.data;
  assert.deepEqual([second.total, second.rows.length, second.total_pages], [32, 10, 4]);
  assert.equal((await admin.get("/api/pages?sort=edits")).status, 400);
  assert.equal((await admin.get("/api/pages?status=deleted")).status, 400);
  const reads = written("WITH registered AS");
  assert.equal(reads.filter(read => read.sql.includes("SELECT * FROM page_directory")).length, 13);
  assert.equal(reads.filter(read => read.sql.includes("SELECT COUNT(*) AS total FROM page_directory")).length, 0);
  assert.equal(sqls.filter(s => /\bdtm_user\b/.test(s.sql) && !s.sql.startsWith("WITH registered AS")).length, 0);
});

test("the page builder's columns not on this database yet: the list opens with every page as the original and says so, a page opens to read, and every write answers 503 in plain words", async () => {
  const admin = await as(1);
  assert.equal((await admin.get("/api/pages")).body.data.table_ready, true);
  missingColumns = true;
  const list = await admin.get("/api/pages");
  assert.equal(list.status, 200, "the screen must not fail because the table is missing");
  assert.equal(list.body.data.total, 32);
  assert.equal(list.body.data.table_ready, false);
  assert.ok(list.body.data.rows.every((row) => row.status === "original" && row.live === null && row.draft === null));
  const page = await admin.get("/api/pages/about");
  assert.equal(page.status, 200);
  assert.deepEqual([page.body.data.table_ready, page.body.data.status, page.body.data.draft_token, page.body.data.history, page.body.data.changes], [false, "original", "none", [], []]);
  assert.equal(fieldOf(page.body.data, TITLE).current, "About Us");
  const message = "Changes can't be saved yet: the Page manager's table is not set up on this database. Ask a developer to run sniff-node/scripts/page-builder-tables-2026-12-09.sql (it adds the page builder's columns to dtm_page and two tables beside it).";
  const writes = [
    await saveDraft(admin, [{ path: TITLE, value: "New words" }]),
    await admin.post("/api/pages/about/publish").send({ draft_token: "1.1" }),
    await admin.post("/api/pages/about/discard").send({ draft_token: "1.1" }),
    await admin.post("/api/pages/about/restore").send({ draft_token: "none", version: 0 }),
  ];
  for (const res of writes) {
    assert.equal(res.status, 503);
    assert.equal(res.body.type, "table_missing");
    assert.equal(res.body.message, message);
  }
  assert.equal(written("SELECT RELEASE_LOCK").length, written("SELECT GET_LOCK").length, "every page lock taken is given back");
});

test("a page that is not one of the 21, or a malformed key: 404 and 400, and nothing is read", async () => {
  const admin = await as(1);
  const unknown = await admin.get("/api/pages/guest_injury_report");
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.message, "That page is not one the Page manager looks after.");
  assert.equal((await admin.get("/api/pages/..%2F..%2Fetc")).status, 400);
  assert.equal((await saveDraft(admin, []).then(() => admin.put("/api/pages/nope/draft").send({ draft_token: "none", note: "", edits: [] }))).status, 404);
});

test("not set up: without LIVE_BACKEND_BASE_URL a page answers 503 in plain words and nothing is asked; the list still opens", async () => {
  delete process.env.LIVE_BACKEND_BASE_URL;
  const admin = await as(1);
  const res = await admin.get("/api/pages/about");
  assert.equal(res.status, 503);
  assert.equal(res.body.type, "not_set_up");
  assert.equal(res.body.message, "The Page manager can't read the app's pages: LIVE_BACKEND_BASE_URL is not set on this admin server. Ask a developer to set it to the app server's address.");
  assert.deepEqual(sourceHits, []);
  const list = await admin.get("/api/pages");
  assert.equal(list.status, 200);
  assert.equal(list.body.data.content_ready, false);
});

test("an app-server address that is this admin server itself is named as such, and nothing is asked", async () => {
  // Seen 8 Dec 2026: the app server's address set to node-admin's own; the admin asked itself and
  // the answer said to deploy sniff-node, which was not the problem.
  const saved = process.env.PORT;
  const admin = await as(1);
  const answers = [];
  try {
    for (const [port, base] of [["", "http://localhost:3004/"], ["3010", "http://127.0.0.1:3010"], ["3010", "http://[::1]:3010/api"]]) {
      if (port) process.env.PORT = port;
      else delete process.env.PORT;
      process.env.LIVE_BACKEND_BASE_URL = base;
      const res = await admin.get("/api/pages/about");
      answers.push([res.status, res.body.type, res.body.message]);
    }
    // Another port on this machine, or another host on the admin's port, is a different server: asked as usual.
    process.env.PORT = "3010";
    process.env.LIVE_BACKEND_BASE_URL = "http://localhost:3011";
    answers.push((await admin.get("/api/pages/about")).body.type);
  } finally {
    if (saved === undefined) delete process.env.PORT;
    else process.env.PORT = saved;
  }
  const self = [503, "source_is_admin", "LIVE_BACKEND_BASE_URL points at this admin server, not at the app server. Set it to the address sniff-node runs on (for example http://localhost:3000 on a computer that runs both), then restart the admin server."];
  assert.deepEqual(answers, [self, self, self, "source_unreachable"]);
  assert.deepEqual(sourceHits, []);
});

test("the page is read from sniff-node's /api/page-source - fresh each time, by its key - and a bad answer is never used", async () => {
  const admin = await as(1);
  assert.equal((await admin.get("/api/pages/about")).status, 200);
  assert.equal((await admin.get("/api/pages/about")).status, 200);
  assert.deepEqual(sourceHits, ["/api/page-source/about", "/api/page-source/about"]);
  const outcomes = [];
  for (const mode of ["down", "old", "bad"]) {
    sourceMode = mode;
    const res = await admin.get("/api/pages/about");
    outcomes.push([mode, res.status, res.body.type, res.body.message]);
  }
  sourceMode = "ok";
  sources.delete("about");
  const gone = await admin.get("/api/pages/about");
  outcomes.push(["missing", gone.status, gone.body.type, gone.body.message]);
  assert.deepEqual(outcomes, [
    ["down", 503, "source_unreachable", "The app server could not be reached to read this page. Please try again in a moment."],
    ["old", 503, "source_outdated", "The app server does not have the Page manager's reader yet. Ask a developer to deploy the sniff-node update that adds /api/page-source."],
    ["bad", 502, "source_invalid", "The app server sent this page in a form the Page manager does not recognise. Ask a developer to check it."],
    ["missing", 503, "page_missing", "This page is not in the app server's content. Ask a developer to check the app server is up to date."],
  ]);
  assert.equal(pageRows.length, 0);
});

test("one page: its sections, switches and fields with the words the app shows now; pictures carry their address", async () => {
  const res = await (await as(1)).get("/api/pages/about");
  assert.equal(res.status, 200);
  const page = res.body.data;
  assert.equal(page.draft_token, "none");
  assert.equal(page.status, "original");
  assert.equal(page.live, null);
  assert.deepEqual(page.sections.map((s) => [s.id, s.label, s.switch.value]), [["hero_section", "Top banner", true], ["body_section", "Body", true], ["steps_section", "Steps", true]]);
  const title = fieldOf(page, TITLE);
  assert.deepEqual([title.value, title.current, title.max, title.required, title.edited], ["About Us", "About Us", 80, true, false]);
  const picture = fieldOf(page, "sections/hero_section/data/desktop_background_image");
  assert.equal(picture.url, `${BASE}/media/app-images/about-us-banner.webp`);
  assert.equal(picture.locked, false);
  const steps = fieldOf(page, STEPS);
  assert.deepEqual([steps.kind, steps.of, steps.value], ["list", "object", [{ origin: 0, title: "Open the map", image: "map1.webp" }]]);
  assert.equal(steps.keys.find((k) => k.key === "image").locked, true);
  assert.equal(page.picture_base, `${BASE}/media/app-images/`, "the builder shows any picture of a list by its name");
  assert.deepEqual(page.page_fields, []);
  assert.equal(page.uploads_ready, true);
  assert.deepEqual(page.history, []);
});

test("one page with a draft: every field names the words the editor starts from, and the changes waiting are listed old to new", async (t) => {
  const appAddress = process.env.FRONTEND_BASE_URL;
  process.env.FRONTEND_BASE_URL = "http://localhost:8081/";
  t.after(() => {
    if (appAddress === undefined) delete process.env.FRONTEND_BASE_URL;
    else process.env.FRONTEND_BASE_URL = appAddress;
  });
  const live = [{ path: TITLE, value: "Our Story", was: content.fingerprint("About Us") }];
  const draft = [
    { path: TITLE, value: "Our Whole Story", was: content.fingerprint("About Us") },
    { path: "sections/body_section/enabled", value: false, was: content.fingerprint(true) },
  ];
  seed({ version: 1, state: "published", edits: live });
  seed({ version: 2, state: "draft", revision: 4, edits: draft, note: "Spring words" });
  const page = (await (await as(1)).get("/api/pages/about")).body.data;
  assert.equal(page.draft_token, "2.4");
  assert.equal(page.status, "draft");
  // The preview is the app's own page: the draft opens with the ticket sniff-node works out from the same row.
  const ticket = require("../src/modules/pages/pages.preview").previewTicket({ screen_key: "about", version: 2, revision: 4, edits: JSON.stringify(draft) });
  assert.deepEqual(page.preview, { app_url: "http://localhost:8081/about-us", draft_url: `http://localhost:8081/about-us?page_preview=${ticket}`, ticket });
  const title = fieldOf(page, TITLE);
  assert.deepEqual([title.value, title.current, title.draft, title.start, title.edited], ["About Us", "Our Story", "Our Whole Story", "Our Whole Story", true]);
  const body = page.sections.find((s) => s.id === "body_section").switch;
  assert.deepEqual([body.value, body.current, body.start], [true, true, false]);
  assert.equal(fieldOf(page, "sections/hero_section/data/desktop_background_image").start, "about-us-banner.webp");
  assert.deepEqual(page.changes, [
    { path: TITLE, section: "Top banner", label: "Title", kind: "text", format: "text", from: "Our Story", to: "Our Whole Story" },
    { path: "sections/body_section/enabled", section: "Body", label: "Shown in the app", kind: "switch", from: true, to: false },
  ]);
  pageRows.length = 0;
  seed({ version: 1, state: "published", edits: live });
  const noDraft = (await (await as(1)).get("/api/pages/about")).body.data;
  assert.equal(fieldOf(noDraft, TITLE).start, "Our Story", "with no draft the editor starts from what the app shows now");
  assert.deepEqual(noDraft.changes, []);
  assert.equal(noDraft.status, "live");
  assert.deepEqual(noDraft.preview, { app_url: "http://localhost:8081/about-us", draft_url: null, ticket: null });
});

test("save draft: the first save adds version 1 as a draft with each change's fingerprint; the answer names the new token", async () => {
  const admin = await as(1);
  const res = await saveDraft(admin, [{ path: TITLE, value: " About Sniffspace " }, { path: "sections/body_section/enabled", value: false }, { path: PARAGRAPH, value: "We connect dog owners with private spaces." }], "none", "Spring wording");
  assert.equal(res.status, 200);
  assert.equal(res.body.data.draft_token, "1.1");
  assert.equal(res.body.data.edit_count, 2, "the unchanged paragraph is not stored");
  // The page's main row is made with its first version, in one transaction; both fill every older column.
  const [main, insert] = written("INSERT INTO dtm_page");
  assert.equal(main.sql, "INSERT INTO dtm_page (kind, entry_key, parent_id, slug, name, description, image_name, image_title, image_alt, gallery_image, meta_title, meta_description, meta_keyword, sort_order, status, created_date, updated_date, user_id, image2, state, version_no, lock_version, content_type, schema_version, content_bytes, updated_by) VALUES ('page', :key, NULL, :slug, :name, '', '', '', '', '', '', '', '', 0, '0', :now, :now, :by, '', 'unpublished', 0, 0, 'edits', 1, 0, :by)");
  assert.equal(insert.sql, "INSERT INTO dtm_page (kind, entry_key, parent_id, slug, name, description, image_name, image_title, image_alt, gallery_image, meta_title, meta_description, meta_keyword, sort_order, status, created_date, updated_date, user_id, image2, state, version_no, lock_version, content_type, schema_version, content, content_bytes, content_hash, note, restored_from_id, updated_by) VALUES ('revision', :key, :main, :slug, :name, '', '', '', '', '', '', '', '', 0, '0', :now, :now, :by, '', 'draft', :version, 1, 'edits', 1, :content, :bytes, :hash, :note, :from, :by)");
  assert.ok(main.transaction && insert.transaction);
  assert.deepEqual(JSON.parse(insert.replacements.content), [
    { path: TITLE, value: "About Sniffspace", was: content.fingerprint("About Us") },
    { path: "sections/body_section/enabled", value: false, was: content.fingerprint(true) },
  ]);
  assert.deepEqual([main.replacements.key, main.replacements.slug, main.replacements.name, main.replacements.by], ["about", "about-us", "About Us", 1]);
  assert.deepEqual([insert.replacements.key, insert.replacements.main, insert.replacements.version, insert.replacements.note, insert.replacements.by, insert.replacements.from], ["about", pageRows[0].id, 1, "Spring wording", 1, null]);
  assert.deepEqual([insert.replacements.bytes, insert.replacements.hash], [Buffer.byteLength(insert.replacements.content, "utf8"), sha256(insert.replacements.content)], "the size in bytes and the SHA-256 prove a restore is exact");
  assert.ok(written("SELECT GET_LOCK").some((s) => s.replacements.lockKey === "admin_app_page_about"));
  const detail = (await admin.get("/api/pages/about")).body.data;
  assert.equal(detail.draft_token, "1.1");
  const title = fieldOf(detail, TITLE);
  assert.deepEqual([title.value, title.current, title.draft, title.edited], ["About Us", "About Us", "About Sniffspace", true]);
  assert.equal(detail.sections[1].switch.draft, false);
});

test("save draft again: the draft is updated in place and its revision goes up; an old token gets 409 and nothing is written", async () => {
  const admin = await as(1);
  await saveDraft(admin, [{ path: TITLE, value: "First" }]);
  const second = await saveDraft(admin, [{ path: TITLE, value: "Second" }], "1.1");
  assert.equal(second.status, 200);
  assert.equal(second.body.data.draft_token, "1.2");
  assert.equal(written("UPDATE dtm_page SET content")[0].sql, "UPDATE dtm_page SET content = :content, content_bytes = :bytes, content_hash = :hash, note = :note, lock_version = lock_version + 1, updated_by = :by, updated_date = :now WHERE id = :id AND kind = 'revision' AND state = 'draft' AND lock_version = :revision");
  assert.equal(written("INSERT INTO dtm_page").length, 2, "the second save adds no row");
  const before = JSON.stringify(pageRows);
  for (const token of ["1.1", "none", "2.1"]) {
    const stale = await saveDraft(admin, [{ path: TITLE, value: "Third" }], token);
    assert.equal(stale.status, 409, token);
    assert.equal(stale.body.message, "Someone else changed this page after you opened it. Open it again to see their changes, then make yours.");
  }
  assert.equal(JSON.stringify(pageRows), before);
});

test("save draft: each problem is named under its own field, nothing is stored, and the first one is the field to show", async () => {
  const admin = await as(1);
  const res = await saveDraft(admin, [{ path: TITLE, value: "" }, { path: "sections/hero_section/data/kicker", value: "<b>x</b>" }, { path: "sections/hero_section/data/url", value: "/x" }]);
  assert.equal(res.status, 400);
  assert.equal(res.body.type, "validation");
  assert.equal(res.body.data.field, TITLE);
  assert.equal(res.body.data.errors[TITLE], "Please enter the title. To hide it, switch its section off instead.");
  assert.equal(res.body.data.errors["sections/hero_section/data/kicker"], "Line above the title can't contain < or >.");
  assert.equal(res.body.data.errors["sections/hero_section/data/url"], "That part of the page can't be changed here.");
  assert.equal(res.body.message, "Please check the highlighted fields.");
  assert.equal(pageRows.length, 0);
});

test("save draft: the request itself is checked - token shape, note limit at 255 and 256, list size", async () => {
  const admin = await as(1);
  assert.equal((await saveDraft(admin, [], "drop table")).status, 400);
  assert.equal((await saveDraft(admin, [], "none", "n".repeat(255))).status, 200);
  const long = await saveDraft(admin, [], "1.1", "n".repeat(256));
  assert.equal(long.status, 400);
  assert.equal(long.body.message, "The note can be up to 255 characters.");
  assert.equal((await saveDraft(admin, [], "1.1", "<script>")).status, 400);
  assert.equal((await admin.put("/api/pages/about/draft").send({ draft_token: "1.1", note: "", edits: Array.from({ length: 3001 }, () => ({ path: TITLE, value: "x" })) })).status, 400);
  assert.equal((await admin.put("/api/pages/about/draft").send({ draft_token: "1.1", note: "", edits: [{ path: TITLE, value: "x", extra: 1 }] })).status, 400);
});

test("save draft (HTML): a paragraph's HTML is cleaned and stored with plain words for older apps; the answer names what was cleaned", async () => {
  const admin = await as(1);
  const res = await saveDraft(admin, [{ path: PARAGRAPH, value: '<p>We <b onclick="x()">connect</b> owners<img src=x onerror=alert(1)></p><ul><li>Safe 🐶 “spaces” &amp; more</li></ul>' }]);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.cleaned, [PARAGRAPH]);
  assert.equal(res.body.message, "The draft was saved. The app keeps showing the live words until you publish it. Some formatting the app can't show (such as scripts, pictures or unsafe links) was taken out of 1 field. Please check it before you publish.");
  const insert = draftInserts()[0];
  assert.equal(insert.replacements.bytes, Buffer.byteLength(insert.replacements.content, "utf8"), "the size is counted in bytes: an emoji is four");
  assert.ok(insert.replacements.bytes > insert.replacements.content.length);
  const stored = { path: PARAGRAPH, value: "<p>We <strong>connect</strong> owners</p><ul><li>Safe 🐶 “spaces” &amp; more</li></ul>", text: "We connect owners\n\n• Safe 🐶 “spaces” & more", format: "html", was: content.fingerprint("We connect dog owners with private spaces.") };
  assert.deepEqual(JSON.parse(insert.replacements.content), [stored]);

  const page = (await admin.get("/api/pages/about")).body.data;
  const paragraph = fieldOf(page, PARAGRAPH);
  assert.deepEqual([paragraph.format, paragraph.value, paragraph.current, paragraph.draft, paragraph.start, paragraph.edited], ["html", "<p>We connect dog owners with private spaces.</p>", "<p>We connect dog owners with private spaces.</p>", stored.value, stored.value, true]);
  assert.equal(paragraph.html, undefined, "the HTML form of the file's words is the value itself, not a second copy");
  assert.deepEqual(page.changes, [{ path: PARAGRAPH, section: "Body", label: "Description", kind: "text", format: "html", from: "<p>We connect dog owners with private spaces.</p>", to: stored.value }]);

  const same = await saveDraft(admin, [{ path: PARAGRAPH, value: "<p>We connect dog owners with private spaces.</p><p></p>" }], "1.1");
  assert.equal(same.status, 200);
  assert.deepEqual([same.body.data.edit_count, same.body.data.cleaned], [0, []], "the file's own words in the editor's form are no change");
  assert.equal(same.body.message, "The draft was saved. The app keeps showing the live words until you publish it.");
});

test("one page: an edit stored in the other format is shown in the field's own format - plain words as HTML, HTML as plain words", async () => {
  const live = [
    { path: PARAGRAPH, value: "Older plain words & more", was: content.fingerprint("We connect dog owners with private spaces.") },
    { path: TITLE, value: "<p>Our <strong>Story</strong></p>", text: "Our Story", format: "html", was: content.fingerprint("About Us") },
  ];
  seed({ version: 1, state: "published", edits: live });
  const page = (await (await as(1)).get("/api/pages/about")).body.data;
  assert.equal(fieldOf(page, PARAGRAPH).current, "<p>Older plain words &amp; more</p>");
  assert.equal(fieldOf(page, TITLE).current, "Our Story");
});

test("one page: a list is sent whole - cards, rows with their pictures, a legal text - and a word of the page itself", async () => {
  sources.set("about", WITH_LISTS());
  const page = (await (await as(1)).get("/api/pages/about")).body.data;
  const cards = fieldOf(page, CARDS);
  assert.deepEqual([cards.kind, cards.of, cards.label, cards.entry, cards.fixed, cards.min, cards.max, cards.edited], ["list", "object", "Cards", "Card", false, 0, null, false]);
  assert.deepEqual(cards.value, [{ origin: 0, title: "Vision", body: "<p>To create parks.</p>" }, { origin: 1, title: "Mission", body: "<p>To connect dogs.</p>" }]);
  assert.deepEqual([cards.current, cards.start, cards.draft], [undefined, undefined, undefined], "a copy equal to the file's own list is not sent again");
  assert.deepEqual(fieldOf(page, ROWS).value.map((row) => [row.image, row.body]), [["about-myth.webp", ["<p>One.</p>", "<p>Two.</p>"]], ["about-truth.webp", ["<p>Three.</p>"]]]);
  assert.deepEqual(fieldOf(page, BLOCKS).value, [{ type: "heading", text: "1. About" }, { type: "paragraph", html: "<p>Write to us.</p>" }]);
  assert.equal(page.sections.flatMap((s) => s.fields).some((f) => f.path.startsWith(`${CARDS}/`)), false, "no card is a field of its own");
  assert.deepEqual(page.page_fields.map((f) => [f.path, f.label, f.value, f.start, f.edited]), [["page/mobile_header_title", "Title in the phone's top bar", "About", "About", false]]);
});

test("save draft (lists): a copied, moved and changed list is stored as one change, opens as it was saved, and its changes are listed entry by entry", async () => {
  sources.set("about", WITH_LISTS());
  const admin = await as(1);
  const wanted = [
    { path: CARDS, value: [{ origin: 1, title: "Mission", body: "<p>To connect dogs.</p>" }, { origin: 0, title: "Our vision", body: "<p>To <b>create</b> parks.</p>" }, { origin: 0, title: "Values", body: "<p>Kind.</p>" }] },
    { path: BLOCKS, value: [{ type: "heading", text: "1. About" }, { type: "paragraph", html: "<p>Write to us.</p>" }, { type: "bullets", items: [{ html: '<p>See the <a href="/faq">FAQ</a>.</p>', children: [] }] }] },
    { path: ROWS, value: [{ origin: 0, title: "Myth", image: "about-myth.webp", body: ["<p>One.</p>", "<p>Two.</p>"] }, { origin: 1, title: "Truth", image: "about-truth.webp", body: ["<p>Three.</p>"] }] },
    { path: "page/mobile_header_title", value: "About us" },
  ];
  const res = await saveDraft(admin, wanted);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.edit_count, 3, "the rows were sent as the file has them, so they are no change");
  const stored = JSON.parse(draftInserts()[0].replacements.content);
  assert.deepEqual(stored[0], {
    path: CARDS,
    format: "list",
    value: [{ title: "Mission", body: "<p>To connect dogs.</p>" }, { title: "Our vision", body: "<p>To <strong>create</strong> parks.</p>" }, { title: "Values", body: "<p>Kind.</p>" }],
    text: [{ title: "Mission", body: "To connect dogs." }, { title: "Our vision", body: "To create parks." }, { title: "Values", body: "Kind." }],
    origins: [1, 0, 0],
    was: content.fingerprint(WITH_LISTS().sections[3].data.cards),
  });
  assert.deepEqual([stored[1].path, stored[1].format, stored[1].text[2]], [BLOCKS, "list", { type: "bullets", items: [{ text: "See the FAQ.", links: [{ text: "FAQ", url: "/faq" }] }] }]);
  assert.deepEqual(stored[2], { path: "page/mobile_header_title", value: "About us", was: content.fingerprint("About") });

  const page = (await admin.get("/api/pages/about")).body.data;
  const cards = fieldOf(page, CARDS);
  assert.deepEqual(cards.start, [{ origin: 1, title: "Mission", body: "<p>To connect dogs.</p>" }, { origin: 0, title: "Our vision", body: "<p>To <strong>create</strong> parks.</p>" }, { origin: 0, title: "Values", body: "<p>Kind.</p>" }]);
  assert.deepEqual([cards.edited, cards.current, cards.draft], [true, undefined, undefined], "the draft is the start; what the app shows is still the file's own list");
  assert.deepEqual(fieldOf(page, ROWS).start, undefined);
  assert.deepEqual(page.changes.map((c) => [c.section, c.group, c.label, c.change, c.from, c.to]), [
    ["Page", undefined, "Title in the phone's top bar", undefined, "About", "About us"],
    ["Body", "1. About", "Bullet list", "added", "", '<ul><li><p>See the <a href="/faq">FAQ</a>.</p></li></ul>'],
    ["Vision and mission", undefined, "Card 1 · Title", "changed", "Vision", "Our vision"],
    ["Vision and mission", undefined, "Card 1 · Text", "changed", "<p>To create parks.</p>", "<p>To <strong>create</strong> parks.</p>"],
    ["Vision and mission", undefined, "Card 2 (Mission)", "moved", "Position 2", "Position 1"],
    ["Vision and mission", undefined, "Card 3 (Values)", "added", "", "Values"],
  ]);

  // Sent again exactly as it opened: nothing new is stored, and nothing is lost.
  const again = await saveDraft(admin, [{ path: CARDS, value: cards.start }, { path: BLOCKS, value: fieldOf(page, BLOCKS).start }, { path: "page/mobile_header_title", value: "About us" }], "1.1");
  assert.equal(again.status, 200);
  assert.deepEqual(JSON.parse(written("UPDATE dtm_page SET content")[0].replacements.content), stored);
});

test("save draft (lists): each problem is named where it is - the list, the entry or the word - and nothing is stored", async () => {
  sources.set("about", WITH_LISTS());
  const admin = await as(1);
  const res = await saveDraft(admin, [
    { path: CARDS, value: [{ origin: 0, title: "", body: "<p>To create parks.</p>" }, { origin: 1, title: "Mission", body: "<p></p>" }] },
    { path: ROWS, value: [] },
    { path: BLOCKS, value: [{ type: "heading", text: "1. About" }, { type: "bullets", items: [] }] },
    { path: `${CARDS}/0/title`, value: "Vision 2" },
  ]);
  assert.equal(res.status, 400);
  assert.deepEqual(res.body.data.errors, {
    [`${CARDS}/0/title`]: "Please enter the title, or delete the card.",
    [`${CARDS}/1/body`]: "Please enter the text, or delete the card.",
    [ROWS]: "Keep at least one row. To hide the rows, switch the section off instead.",
    [`${BLOCKS}/1`]: "Keep at least one point in the list, or delete the list.",
  });
  assert.equal(pageRows.length, 0);
  const tooMany = await saveDraft(admin, [{ path: CARDS, value: Array.from({ length: 1001 }, () => "x") }]);
  assert.equal(tooMany.status, 400, "a list of more than 1,000 entries is refused before it is read");
  const outside = await saveDraft(admin, [{ path: "seo/title", value: "x" }]);
  assert.equal(outside.status, 400);
  assert.equal(pageRows.length, 0);
});

test("a published list is what the app shows now; when the page file's list changes, the stored list no longer fits and is offered back", async () => {
  sources.set("about", WITH_LISTS());
  const admin = await as(1);
  const first = await saveDraft(admin, [{ path: CARDS, value: [{ origin: 0, title: "Our vision", body: "<p>To create parks.</p>" }, { origin: 1, title: "Mission", body: "<p>To connect dogs.</p>" }] }]);
  assert.equal((await admin.post("/api/pages/about/publish").send({ draft_token: first.body.data.draft_token })).status, 200);
  const live = fieldOf((await admin.get("/api/pages/about")).body.data, CARDS);
  assert.deepEqual([live.current.map((card) => card.title), live.start, live.edited], [["Our vision", "Mission"], undefined, true], "with no draft the builder starts from what the app shows");

  const changed = WITH_LISTS();
  changed.sections[3].data.cards.push({ title: "Promise", body: "To care." });
  sources.set("about", changed);
  const page = (await admin.get("/api/pages/about")).body.data;
  const cards = fieldOf(page, CARDS);
  assert.deepEqual([cards.value.length, cards.current, cards.edited], [3, undefined, false], "the app shows the file's three cards: the stored list was for the two before");
  assert.deepEqual(cards.stale_live.map((card) => card.title), ["Our vision", "Mission"]);
  assert.equal(page.live.stale_count, 1);
});

test("picture of a list entry: shaped like the entry it replaces - a new entry names the entry it was copied from", async () => {
  sources.set("about", WITH_LISTS());
  await sharp({ create: { width: 600, height: 400, channels: 3, background: "#225588" } }).webp().toFile(path.join(mediaDir, "app-images", "about-truth.webp"));
  const admin = await as(1);
  const upload = await sharp({ create: { width: 1600, height: 1600, channels: 3, background: "#ffcc00" } }).png().toBuffer();
  const res = await admin.post("/api/pages/about/picture").field("path", `${ROWS}/1/image`).attach("file", upload, "new.png");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.data.width, res.body.data.height], [600, 400]);
  const rows = [{ origin: 0, title: "Myth", image: "about-myth.webp", body: ["<p>One.</p>"] }, { origin: 1, title: "Truth", image: res.body.data.value, body: ["<p>Three.</p>"] }, { origin: 1, title: "New row", image: "about-truth.webp", body: ["<p>Four.</p>"] }];
  const saved2 = await saveDraft(admin, [{ path: ROWS, value: rows }]);
  assert.equal(saved2.status, 200, JSON.stringify(saved2.body));
  const send = (p) => admin.post("/api/pages/about/picture").field("path", p).attach("file", upload, "new.png");
  for (const bad of [`${ROWS}/9/image`, `${ROWS}/1/title`, `${ROWS}/image`, `${ROWS}/1/image/0`, `${CARDS}/0/image`, ROWS]) {
    assert.equal((await send(bad)).body.message, "That part of the page is not a picture that can be changed here.", bad);
  }
  assert.equal((await send(`${ROWS}/0/image`)).status, 409, "the entry's own picture is not on the server, so its shape is unknown");
});

test("save draft: a draft over 2 MB is refused with 413 in plain words and nothing is stored; the Page manager takes a body up to 4 MB, the rest of the API 1 MB", async () => {
  const many = (n) => {
    const page = ABOUT();
    page.sections.push({ id: "long_section", enabled: true, data: { blocks: Array.from({ length: n }, (_, i) => ({ type: "paragraph", text: `Paragraph ${i}` })) } });
    return page;
  };
  sources.set("about", many(60));
  const admin = await as(1);
  // One long text: each paragraph is stored twice (as HTML and as plain words), about 40 KB.
  const edits = (n) => [{ path: "sections/long_section/data/blocks", value: Array.from({ length: n }, () => ({ type: "paragraph", html: `<p>${"d".repeat(19993)}</p>` })) }];
  const big = await saveDraft(admin, edits(60));
  assert.equal(big.status, 413, "1.2 MB of HTML gets past the parser, and its 2.4 MB of stored changes are refused");
  assert.equal(big.body.type, "too_large");
  assert.equal(big.body.message, "This draft is too large to save: its changes come to more than 2 MB. Please shorten some of them.");
  assert.equal(pageRows.length, 0);
  const fits = await saveDraft(admin, edits(40));
  assert.equal(fits.status, 200, "1.6 MB of stored changes fit");
  assert.equal(fits.body.data.edit_count, 1, "a text is one change, however many of its blocks changed");
  const huge = await admin.put("/api/pages/about/draft").set("Content-Type", "application/json").send(JSON.stringify({ draft_token: "1.1", note: "", edits: [{ path: TITLE, value: "x".repeat(4.2 * 1024 * 1024) }] }));
  assert.equal(huge.status, 413);
  assert.equal(huge.body.message, "The request is too large.");
  const elsewhere = await request(app).post("/api/auth/sign-in").set("Content-Type", "application/json").send(JSON.stringify({ email: "u1@t.example", password: "x".repeat(1.2 * 1024 * 1024) }));
  assert.equal(elsewhere.status, 413, "the rest of the API keeps its 1 MB limit");
});

test("draftTooLarge counts bytes, not characters, at N-1, N and N+1", () => {
  const { DRAFT_MAX_BYTES, draftTooLarge } = require("../src/modules/pages/pages.helper");
  assert.equal(DRAFT_MAX_BYTES, 2 * 1024 * 1024);
  const sized = (bytes) => [{ path: "p", value: "x".repeat(bytes - 25) }];
  assert.equal(JSON.stringify(sized(100)).length, 100);
  assert.equal(draftTooLarge(sized(DRAFT_MAX_BYTES - 1)), false);
  assert.equal(draftTooLarge(sized(DRAFT_MAX_BYTES)), false);
  assert.equal(draftTooLarge(sized(DRAFT_MAX_BYTES + 1)), true);
  assert.equal(draftTooLarge([{ path: "p", value: "🐶".repeat(DRAFT_MAX_BYTES / 4) }]), true, "an emoji is four bytes in the column");
});

test("publish: the draft is frozen as the live version and copied into the page's main row in one transaction under the page lock; the one before stays as an earlier version", async () => {
  const admin = await as(1);
  await saveDraft(admin, [{ path: TITLE, value: "Version one" }]);
  assert.equal((await admin.post("/api/pages/about/publish").send({ draft_token: "1.1" })).status, 200);
  await saveDraft(admin, [{ path: TITLE, value: "Version two" }]);
  sqls = [];
  const res = await admin.post("/api/pages/about/publish").send({ draft_token: "2.1" });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.version, 2);
  assert.equal(res.body.message, "Published. The app shows the new words the next time the page is opened.");
  assert.deepEqual(versions().map((row) => [row.version, row.state]), [[1, "archived"], [2, "published"]]);
  const [frozen, copied] = written("UPDATE dtm_page SET state = 'published'");
  assert.equal(frozen.sql, "UPDATE dtm_page SET state = 'published', published_by = :by, published_date = :now WHERE id = :id AND kind = 'revision' AND state = 'draft' AND lock_version = :revision");
  assert.equal(copied.sql, "UPDATE dtm_page SET state = 'published', version_no = :version, content = :content, content_bytes = :bytes, content_hash = :hash, note = :note, published_by = :by, published_date = :now, updated_by = :by, updated_date = :now, lock_version = lock_version + 1 WHERE id = :main AND kind = 'page' AND parent_id IS NULL");
  assert.ok(frozen.transaction && copied.transaction);
  // The main row holds the live version whole, so the app reads one row for the page.
  const page = pageRows.find((row) => row.kind === "page");
  assert.deepEqual([page.state, page.version_no, JSON.parse(page.content).map((edit) => edit.value), page.content_hash], ["published", 2, ["Version two"], sha256(page.content)]);
  const detail = (await admin.get("/api/pages/about")).body.data;
  assert.equal(detail.live.version, 2);
  assert.equal(fieldOf(detail, TITLE).current, "Version two");
  assert.deepEqual(detail.history.map((h) => [h.version, h.state]), [[2, "published"], [1, "archived"]]);
});

test("publish: no draft is 404, an old token is 409, and edits that no longer fit the page file block it", async () => {
  const admin = await as(1);
  assert.equal((await admin.post("/api/pages/about/publish").send({ draft_token: "1.1" })).status, 404);
  await saveDraft(admin, [{ path: TITLE, value: "New title" }]);
  assert.equal((await admin.post("/api/pages/about/publish").send({ draft_token: "1.0" })).status, 409);
  const changed = ABOUT();
  changed.sections[0].data.title = "About Sniffspace (developer's new words)";
  sources.set("about", changed);
  const res = await admin.post("/api/pages/about/publish").send({ draft_token: "1.1" });
  assert.equal(res.status, 409);
  assert.equal(res.body.message, "The page file changed after this draft was saved, so 1 change no longer fits. Open the draft, check it and save it again.");
  assert.deepEqual(res.body.data.stale, [TITLE]);
  assert.equal(versions()[0].state, "draft");
});

test("an edit that no longer fits is not offered as the starting words: the field starts from the file, with the old words beside it", async () => {
  const admin = await as(1);
  await saveDraft(admin, [{ path: TITLE, value: "New title" }]);
  const changed = ABOUT();
  changed.sections[0].data.title = "About Sniffspace";
  sources.set("about", changed);
  const title = fieldOf((await admin.get("/api/pages/about")).body.data, TITLE);
  assert.equal(title.value, "About Sniffspace");
  assert.equal(title.draft, undefined);
  assert.equal(title.stale_draft, "New title");
});

test("discard: the draft is kept as discarded, never shown; restore makes a draft from an earlier version or from the original words", async () => {
  const admin = await as(1);
  await saveDraft(admin, [{ path: TITLE, value: "Live words" }]);
  await admin.post("/api/pages/about/publish").send({ draft_token: "1.1" });
  await saveDraft(admin, [{ path: TITLE, value: "Abandoned" }]);
  const discard = await admin.post("/api/pages/about/discard").send({ draft_token: "2.1" });
  assert.equal(discard.status, 200);
  assert.deepEqual(versions().map((row) => [row.version, row.state]), [[1, "published"], [2, "discarded"]]);
  assert.equal((await admin.post("/api/pages/about/discard").send({ draft_token: "2.1" })).status, 404);

  const back = await admin.post("/api/pages/about/restore").send({ draft_token: "none", version: 0 });
  assert.equal(back.status, 200);
  assert.equal(back.body.data.edit_count, 0);
  const draft = versions().find((row) => row.state === "draft");
  assert.deepEqual([draft.version, JSON.parse(draft.edits)], [3, []]);
  assert.equal(draft.note, "The original words");
  assert.equal(draft.restored_from_id, null, "the file's own words are no version");

  const again = await admin.post("/api/pages/about/restore").send({ draft_token: "3.1", version: 1 });
  assert.equal(again.status, 200);
  assert.deepEqual(JSON.parse(versions().find((row) => row.state === "draft").edits).map((e) => e.value), ["Live words"]);
  assert.equal(versions().find((row) => row.state === "draft").note, "Restored from version 1");
  assert.equal(versions().find((row) => row.state === "draft").restored_from_id, versions().find((row) => row.version === 1).id, "the draft names the version it was made from");
  assert.equal((await admin.post("/api/pages/about/restore").send({ draft_token: "3.2", version: 9 })).status, 404);
  assert.equal((await admin.post("/api/pages/about/restore").send({ draft_token: "3.2", version: 2 })).status, 404, "a discarded draft is not a version to go back to");
});

test("restore keeps an HTML change whole, so an older app still gets plain words and never a tag", async () => {
  const admin = await as(1);
  const DESCRIPTION = "sections/hero_section/data/description";
  await saveDraft(admin, [{ path: DESCRIPTION, value: "<p>Find a <strong>safe</strong> space.</p>" }]);
  await admin.post("/api/pages/about/publish").send({ draft_token: "1.1" });
  const published = JSON.parse(versions().find((row) => row.version === 1).edits)[0];
  assert.deepEqual([published.format, published.text], ["html", "Find a safe space."]);

  const back = await admin.post("/api/pages/about/restore").send({ draft_token: "none", version: 1 });
  assert.equal(back.status, 200);
  const restored = JSON.parse(versions().find((row) => row.state === "draft").edits)[0];
  assert.deepEqual(restored, published, "the restored edit keeps its format and its plain words");
});

test("busy: while another admin holds the page lock nothing is written and the answer is 409", async () => {
  const admin = await as(1);
  lockFree = false;
  const res = await saveDraft(admin, [{ path: TITLE, value: "x" }]);
  assert.equal(res.status, 409);
  assert.equal(res.body.message, "Someone else is changing this page right now. Please try again in a moment.");
  assert.equal(pageRows.length, 0);
});

test("picture: shaped to the original's size, stored as webp under app-images/pages, and offered back as its file name", async () => {
  const admin = await as(1);
  const upload = await sharp({ create: { width: 2000, height: 2000, channels: 3, background: "#ffcc00" } }).png().toBuffer();
  const res = await admin.post("/api/pages/about/picture").field("path", "sections/hero_section/data/desktop_background_image").attach("file", upload, "new banner.png");
  assert.equal(res.status, 200);
  assert.match(res.body.data.value, /^pages\/about-[0-9a-f]{12}\.webp$/);
  assert.equal(res.body.data.url, `${BASE}/media/app-images/${res.body.data.value}`);
  const stored = path.join(mediaDir, "app-images", res.body.data.value);
  const meta = await sharp(fs.readFileSync(stored)).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ["webp", 1440, 750]);
  assert.equal(pageRows.length, 0, "an upload stores no draft by itself");
  const saved2 = await saveDraft(admin, [{ path: "sections/hero_section/data/desktop_background_image", value: res.body.data.value }]);
  assert.equal(saved2.status, 200);
});

test("picture: refused when it is not a picture of this page, locked, too small, not an image, a double extension, too large, or uploads are not set up", async () => {
  const admin = await as(1);
  const png = (w, h) => sharp({ create: { width: w, height: h, channels: 3, background: "#ffffff" } }).png().toBuffer();
  const send = (p, buffer, name) => admin.post("/api/pages/about/picture").field("path", p).attach("file", buffer, name);
  const hero = "sections/hero_section/data/desktop_background_image";
  assert.equal((await send(TITLE, await png(1500, 800), "a.png")).body.message, "That part of the page is not a picture that can be changed here.");
  assert.equal((await send("sections/steps_section/data/steps/0/image", await png(1500, 800), "a.png")).body.message, "This picture can't be changed without an app release.");
  const small = await send(hero, await png(700, 300), "a.png");
  assert.equal(small.status, 400);
  assert.equal(small.body.message, "This picture is too small for this place: it needs to be at least 720 × 375 pixels (the original is 1440 × 750).");
  assert.equal((await send(hero, Buffer.from("not a picture"), "a.png")).body.message, "That file is not a valid picture. Please upload a JPG, PNG or WEBP picture.");
  assert.equal((await send(hero, await png(1500, 800), "a.gif")).body.message, "Only JPG, PNG or WEBP pictures are allowed.");
  assert.equal((await send(hero, await png(1500, 800), "a.php.png")).body.message, "That file name is not allowed.");
  const big = await send(hero, Buffer.alloc(5 * 1024 * 1024 + 1), "a.png");
  assert.equal(big.status, 400);
  assert.equal(big.body.message, "The picture is too large. The limit is 5 MB.");
  delete process.env.APP_MEDIA_DIR;
  const off = await send(hero, await png(1500, 800), "a.png");
  assert.equal(off.status, 503);
  assert.deepEqual(fs.readdirSync(path.join(mediaDir, "app-images")), ["about-us-banner.webp"], "nothing was written");
});

test("picture: when the original cannot be found its shape is unknown, so the upload is refused rather than guessed", async () => {
  fs.rmSync(path.join(mediaDir, "app-images", "about-us-banner.webp"));
  const admin = await as(1);
  const upload = await sharp({ create: { width: 1500, height: 800, channels: 3, background: "#ffffff" } }).png().toBuffer();
  const res = await admin.post("/api/pages/about/picture").field("path", "sections/hero_section/data/desktop_background_image").attach("file", upload, "a.png");
  assert.equal(res.status, 409);
  assert.equal(res.body.message, "The original picture for this place (about-us-banner.webp) is not on the server, so the new one can't be shaped to fit it.");
});

test("every change is written to the activity log with who did it", async () => {
  const admin = await as(1);
  await saveDraft(admin, [{ path: TITLE, value: "Logged" }]);
  await admin.post("/api/pages/about/publish").send({ draft_token: "1.1" });
  const types = db.tables.ActivityLog.map((row) => row.log_type);
  assert.ok(types.includes("App page draft saved"));
  assert.ok(types.includes("App page published"));
  const published = db.tables.ActivityLog.find((row) => row.log_type === "App page published");
  assert.match(published.description, /About Us .*version 1.*admin 1/);
});

test("P1.5: a page lives in dtm_page like a WordPress post - one main row at the page's address, every version a row pointing to it, every older column filled", async () => {
  const admin = await as(1);
  await saveDraft(admin, [{ path: TITLE, value: "One" }]);
  assert.equal((await admin.post("/api/pages/about/publish").send({ draft_token: "1.1" })).status, 200);
  await saveDraft(admin, [{ path: TITLE, value: "Two" }]);
  const [main, ...rest] = pageRows;
  assert.deepEqual([main.kind, main.entry_key, main.parent_id, main.slug, main.name, main.content_type, main.state, main.version_no], ["page", "about", null, "about-us", "About Us", "edits", "published", 1]);
  assert.deepEqual(rest.map((row) => [row.kind, row.entry_key, row.parent_id, row.version_no, row.state]), [["revision", "about", main.id, 1, "published"], ["revision", "about", main.id, 2, "draft"]]);
  const inserts = written("INSERT INTO dtm_page");
  assert.equal(inserts.length, 3, "one main row, then one row per version");
  for (const insert of inserts) {
    for (const column of OLDER_REQUIRED) assert.match(insert.sql, new RegExp(`[(, ]${column}[,)]`), `${column} is filled by every INSERT`);
    assert.doesNotMatch(insert.sql, /main_entry|page_address|open_draft_of/, "the database fills those in");
  }
  // The names come from dtm_user by id, the way WordPress shows a post's author.
  const detail = (await admin.get("/api/pages/about")).body.data;
  assert.deepEqual([detail.live.published_by_name, detail.draft.updated_by_name], ["F1 Admin", "F1 Admin"]);
  assert.deepEqual(detail.history.map((h) => [h.version, h.state, h.published_by_name, h.edit_count]), [[1, "published", "F1 Admin", 1]]);
});

test("P1.5: a published version never changes - later saves, a publish and a restore leave its row exactly as it was", async () => {
  const admin = await as(1);
  await saveDraft(admin, [{ path: TITLE, value: "One" }]);
  await admin.post("/api/pages/about/publish").send({ draft_token: "1.1" });
  const frozen = { ...pageRows.find((row) => row.kind === "revision" && row.version_no === 1) };
  await saveDraft(admin, [{ path: TITLE, value: "Two" }]);
  assert.equal((await admin.post("/api/pages/about/publish").send({ draft_token: "2.1" })).status, 200);
  assert.equal((await admin.post("/api/pages/about/restore").send({ draft_token: "none", version: 1 })).status, 200);
  assert.equal((await saveDraft(admin, [{ path: TITLE, value: "Three" }], "3.1")).status, 200);
  assert.deepEqual(pageRows.find((row) => row.kind === "revision" && row.version_no === 1), frozen);
  assert.deepEqual(versions().map((row) => [row.version, row.state]), [[1, "archived"], [2, "published"], [3, "draft"]]);
});

test("P1.5: when another page already has this page's address the database refuses it: 409 in plain words and nothing is written", async () => {
  // A page made elsewhere (the builder, later) at /about-us: dtm_page allows one page per address.
  pageRows.push({ id: 7, kind: "page", entry_key: "about_new", parent_id: null, slug: "about-us", name: "About (new)", state: "unpublished", version_no: 0, lock_version: 0, content_type: "blocks", schema_version: 1, content: null, content_bytes: 0, content_hash: null, note: null, restored_from_id: null, user_id: 1, created_date: NOW(), updated_date: NOW(), updated_by: 1, published_by: null, published_date: null });
  const before = JSON.stringify(pageRows);
  const res = await saveDraft(await as(1), [{ path: TITLE, value: "x" }]);
  assert.equal(res.status, 409);
  assert.equal(res.body.type, "address_taken");
  assert.equal(res.body.message, "Another page already uses this page's address (/about-us), so its changes can't be saved. Ask a developer to check the page addresses.");
  assert.equal(JSON.stringify(pageRows), before);
});

test("P1.5: the changes are counted once per stored version, never on every load: a version saved here is never counted, one met for the first time is counted by the database in one query, and the counts stay exact", async () => {
  const admin = await as(1);
  // Words no other test stores, so nothing has counted them yet.
  seed({ version: 1, state: "published", edits: [{ path: TITLE, value: "Counted once: live", was: "x" }, { path: "p2", value: "two", was: "y" }] });
  const draft = seed({ key: "terms_of_service", version: 1, state: "draft", edits: [{ path: "p", value: "Counted once: draft", was: "z" }] });
  const aboutMain = pageRows.find((row) => row.kind === "page" && row.entry_key === "about");
  const counting = () => written("SELECT id, content_hash AS hash");
  const rowOf = async (key) => (await admin.get("/api/pages")).body.data.rows.find((row) => row.key === key);
  assert.equal((await rowOf("about")).live.edit_count, 2);
  assert.equal((await rowOf("terms_of_service")).draft.edit_count, 1);
  assert.equal(counting().length, 1, "one query counts every version met for the first time");
  assert.deepEqual([...counting()[0].replacements.ids].sort((a, b) => a - b), [aboutMain.id, draft.id].sort((a, b) => a - b));
  for (let i = 0; i < 3; i += 1) await admin.get("/api/pages");
  assert.equal(counting().length, 1, "the same stored words are never counted again");

  // A draft saved here is counted from what was saved, and so is the live copy its publish makes.
  assert.equal((await saveDraft(admin, [{ path: TITLE, value: "Counted once: saved here" }], "none")).status, 200);
  assert.equal((await rowOf("about")).draft.edit_count, 1);
  assert.equal((await admin.post("/api/pages/about/publish").send({ draft_token: "2.1" })).status, 200);
  assert.equal((await rowOf("about")).live.edit_count, 1);
  const history = (await admin.get("/api/pages/about")).body.data.history;
  assert.deepEqual(history.map((h) => [h.version, h.state, h.edit_count]), [[2, "published", 1], [1, "archived", 2]]);
  assert.equal(counting().length, 1, "nothing saved here, and nothing counted before, is counted again");
  for (const sql of [written("WITH registered AS")[0].sql, written("SELECT v.version_no AS version")[0].sql]) {
    assert.doesNotMatch(sql, /\bcontent\b/, "neither the list nor the history reads the stored changes");
  }
});

test("P1.5: a stored version without its SHA-256 (written by something else) is still counted exactly, on every load", async () => {
  const admin = await as(1);
  const version = seed({ key: "media", version: 1, state: "draft", edits: [{ path: "p", value: "No hash here", was: "x" }, { path: "q", value: "two", was: "y" }] });
  version.content_hash = null;
  for (let i = 0; i < 2; i += 1) assert.equal((await admin.get("/api/pages")).body.data.rows.find((row) => row.key === "media").draft.edit_count, 2);
  assert.equal(written("SELECT id, content_hash AS hash").length, 2);
});

test("P1.5: a first save that fails half-way leaves no page behind: the main row and its first version are written together or not at all", async () => {
  failOn = /^INSERT INTO dtm_page .*VALUES \('revision',/;
  const res = await saveDraft(await as(1), [{ path: TITLE, value: "Half-way" }]);
  assert.equal(res.status, 500);
  assert.deepEqual(pageRows, []);
  assert.equal(written("INSERT INTO dtm_page").length, 2, "the main row was written, then undone with the version");
});

test("P1.5: a publish that fails half-way changes nothing: the draft stays a draft and the app keeps the live version", async () => {
  seed({ version: 1, state: "published", edits: [{ path: TITLE, value: "Live words", was: content.fingerprint("About Us") }] });
  seed({ version: 2, state: "draft", edits: [{ path: TITLE, value: "Draft words", was: content.fingerprint("About Us") }] });
  const before = JSON.stringify(pageRows);
  failOn = /^UPDATE dtm_page SET state = 'published', version_no = :version/;
  const res = await (await as(1)).post("/api/pages/about/publish").send({ draft_token: "2.1" });
  assert.equal(res.status, 500);
  assert.equal(JSON.stringify(pageRows), before);
  assert.deepEqual(versions().map((row) => [row.version, row.state]), [[1, "published"], [2, "draft"]]);
});

test("P1.5: a version saved or published by an admin no longer in dtm_user is named by id, never left blank", async () => {
  seed({ version: 1, state: "published", edits: [], by: 99 });
  seed({ version: 2, state: "draft", edits: [], by: 98 });
  const admin = await as(1);
  const row = (await admin.get("/api/pages")).body.data.rows.find((r) => r.key === "about");
  assert.deepEqual([row.live.published_by_name, row.draft.updated_by_name], ["Admin 99", "Admin 98"]);
  const page = (await admin.get("/api/pages/about")).body.data;
  assert.deepEqual([page.live.published_by_name, page.draft.updated_by_name, page.history[0].published_by_name], ["Admin 99", "Admin 98", "Admin 99"]);
});

test("P1.5: a version from the original import (admin id 0, nobody) carries no name, so the screen says 'an admin'", async () => {
  seed({ version: 1, state: "published", edits: [], by: 0 });
  seed({ version: 2, state: "draft", edits: [], by: 0 });
  const admin = await as(1);
  const row = (await admin.get("/api/pages")).body.data.rows.find((r) => r.key === "about");
  assert.deepEqual([row.live.published_by_name, row.draft.updated_by_name], ["", ""]);
  const page = (await admin.get("/api/pages/about")).body.data;
  assert.deepEqual([page.live.published_by_name, page.draft.updated_by_name, page.history[0].published_by_name], ["", "", ""]);
});

test("P1.5: a database fault that is not the missing builder columns fails loudly, never as 'not set up'", async () => {
  const admin = await as(1);
  for (const error of [
    new DatabaseError(Object.assign(new Error("Unknown column 'nope' in 'field list'"), { code: "ER_BAD_FIELD_ERROR", errno: 1054 })),
    new DatabaseError(Object.assign(new Error("Table '2026_sniffspace_stg.dtm_user' doesn't exist"), { code: "ER_NO_SUCH_TABLE", errno: 1146 })),
    new DatabaseError(Object.assign(new Error("Deadlock found when trying to get lock"), { code: "ER_LOCK_DEADLOCK", errno: 1213 })),
  ]) {
    fault = error;
    assert.equal((await admin.get("/api/pages")).status, 500, error.message);
    assert.equal((await admin.get("/api/pages/about")).status, 500, error.message);
    assert.equal((await saveDraft(admin, [{ path: TITLE, value: "x" }])).status, 500, error.message);
  }
});

test("a Pages viewer can preview a published revision without touching its draft", async () => {
  const route = "/api/pages/about/versions/";
  assert.equal((await request(app).get(route + "1")).status, 401);
  assert.equal((await (await as(5)).get(route + "1")).status, 403);
  const admin = await as(1);
  const edits = [{ path: "page/title", value: "Quiet gardens" }];
  seed({ version: 1, state: "published", edits });
  seed({ version: 2, state: "published" });
  seed({ version: 3, state: "draft", edits: [{ path: "page/title", value: "Private" }] });
  const before = JSON.stringify(pageRows);
  const answer = await admin.get(route + "1");
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.data.content, edits);
  for (const number of ["0", "-1", "1000000000", "1a"]) assert.equal((await admin.get(route + number)).status, 400);
  for (const address of [route + "3", route + "999999999", "/api/pages/home/versions/1"]) assert.equal((await admin.get(address)).status, 404);
  assert.equal(JSON.stringify(pageRows), before);
});
