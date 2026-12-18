// Page builder P1.4 (owner's go, 9 December 2026): versions as dtm_page rows, like WordPress.
// An entry (a page, a header or footer, a Saved section, a template, a component, a screen's words)
// is one main row, found by main_entry '<kind>:<key>'; every version is a 'revision' row pointing at
// it. A version is 'draft' (at most one per entry: uq_page_open_draft), 'scheduled', 'published' or
// 'discarded', and never changes once published or discarded. Publishing freezes the open draft and
// copies it into the main row in one transaction, so the app reads one row and never half a page.
// A scheduled version needs no cron: every call here first publishes what has fallen due, dated at
// its own time. A page's published_date only ever moves forward (by at least a second), so "what was
// live at T" has one answer even for two publishes in the same second and in the hour the Sydney
// clock repeats when daylight saving ends.
// Each entry's writes run under its own named lock, and every UPDATE of a version carries the state
// and lock_version it expects, so a second server process (sniff-node picks up due versions too,
// P2.3) can never be overwritten. Rows of another content type - the Page manager's 'edits' - are
// never written here. Dates are written in the site clock (Sydney), as everywhere in the project.
// The HTTP routes, permissions and request validation that call this are P2.1.
const crypto = require("node:crypto");
const { removablePage } = require("./builder.page-policy");
const { sequelize } = require("../../bootstrap/database");
const { siteNow } = require("../../helpers/clock.helper");
const { withNamedLock, withNamedLocks } = require("../../helpers/lock.helper");
const { wallText } = require("../../helpers/db-date.helper");
const log = require("../../helpers/log.helper");
const { prepareContent, verifyStored } = require("./builder.content");
const { compareContent } = require("./builder.compare");
const { isBuilderAddress, ADDRESS_LOCK, REDIRECT_AT } = require("./builder.address");

const KINDS = new Set(["page", "shared_part", "saved_section", "template", "component", "screen_words"]);
/* Made only in the library (P2.1f), where each gets its name and key under the naming rules; never by a first draft. */
const LIBRARY_KINDS = new Set(["component", "template", "saved_section"]);
const CONTENT_TYPES = new Set(["blocks", "definition", "words"]);
/* How long an "is editing" notice counts after the admin's editor last said so. */
const EDITING_SECONDS = 120;
const WALL = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

const BUSY = "Someone else is changing this page right now. Please try again in a moment.";
const CHANGED = "Someone else changed this draft after you opened it. Load their version, or keep yours as a copy and add your changes again.";
const DAMAGED = "This version's stored content no longer matches its fingerprint, so it can't be used. Ask a developer to check it.";
const WRONG_TYPE = "This page is still looked after by the Page manager, so the page builder can't change it yet.";
const NOT_IN_LIBRARY = "Add it to the library first: that is where it gets its name and key.";

const DRAFT_ONLY = "WHERE id = :id AND kind = 'revision' AND state = 'draft' AND lock_version = :revision";
/* The older columns get the blanks the old site's own pages hold; status '0' keeps the row off the old site's lists. */
const OLD_COLUMNS = "description, image_name, image_title, image_alt, gallery_image, meta_title, meta_description, meta_keyword, sort_order, status, created_date, updated_date, user_id, image2";
const OLD_VALUES = "'', '', '', '', '', '', '', '', 0, '0', :now, :now, :by, ''";
const SQL = Object.freeze({
  /* The main row, through uq_page_main_entry. Never its content: that can be 12 MB. */
  MAIN: "SELECT id, entry_key, name, slug, state, version_no, content_type, serve_from_builder, published_date, editing_by, editing_since, deleted_date FROM dtm_page WHERE main_entry = :entry",
  UNPUBLISH: "UPDATE dtm_page SET state='unpublished', version_no=0, published_by=NULL, published_date=NULL, updated_by=:by, updated_date=:now, lock_version=lock_version+1 WHERE id=:id AND kind='page' AND parent_id IS NULL AND content_type='blocks' AND deleted_date IS NULL AND state='published' AND version_no=:version",
  LOCK_TRASH: "SELECT id FROM dtm_page WHERE id=:main AND entry_key=:key AND kind='page' AND parent_id IS NULL AND content_type='blocks' AND deleted_date=:trashed AND version_no=:version FOR UPDATE",
  PAGE_REDIRECT: "SELECT id FROM dtm_page_redirect WHERE deleted_date IS NULL AND (to_page_id=:main OR to_path=:path) LIMIT 1",
  DELETE_REVISIONS: "DELETE FROM dtm_page WHERE kind='revision' AND parent_id=:main",
  DELETE_PAGE: "DELETE FROM dtm_page WHERE id=:main AND entry_key=:key AND kind='page' AND parent_id IS NULL AND content_type='blocks' AND deleted_date=:trashed AND version_no=:version",
  BIN_PAGE: "UPDATE dtm_page SET deleted_date=:now, updated_by=:by, updated_date=:now WHERE id=:id AND kind='page' AND content_type='blocks' AND deleted_date IS NULL",
  RESTORE_PAGE: "UPDATE dtm_page SET deleted_date=NULL, updated_by=:by, updated_date=:now WHERE id=:id AND kind='page' AND content_type='blocks' AND deleted_date IS NOT NULL",
  /* The one open draft, through uq_page_open_draft. */
  DRAFT: "SELECT id, version_no, lock_version, content, content_bytes, content_hash, note, updated_by, updated_date FROM dtm_page WHERE open_draft_of = :main",
  SCHEDULED: "SELECT version_no, publish_at, note, updated_by FROM dtm_page WHERE parent_id = :main AND kind = 'revision' AND state = 'scheduled' ORDER BY publish_at, version_no",
  /* Versions whose time has come, oldest first, so the latest one ends up live. No content: the sort never carries 12 MB a row. */
  DUE: "SELECT id FROM dtm_page WHERE parent_id = :main AND kind = 'revision' AND state = 'scheduled' AND publish_at <= :now ORDER BY publish_at, version_no",
  NEXT_VERSION: "SELECT COALESCE(MAX(version_no), 0) + 1 AS next FROM dtm_page WHERE parent_id = :main",
  INSERT_MAIN: `INSERT INTO dtm_page (kind, entry_key, parent_id, slug, name, ${OLD_COLUMNS}, state, version_no, lock_version, content_type, schema_version, content_bytes, updated_by, serve_from_builder) VALUES (:kind, :key, NULL, :slug, :name, ${OLD_VALUES}, 'unpublished', 0, 0, :type, 1, 0, :by, :serve)`,
  INSERT_DRAFT: `INSERT INTO dtm_page (kind, entry_key, parent_id, slug, name, ${OLD_COLUMNS}, state, version_no, lock_version, content_type, schema_version, content, content_bytes, content_hash, note, restored_from_id, updated_by) VALUES ('revision', :key, :main, :slug, :name, ${OLD_VALUES}, 'draft', :version, 1, :type, 1, :content, :bytes, :hash, :note, :from, :by)`,
  SAVE_DRAFT: `UPDATE dtm_page SET content = :content, content_bytes = :bytes, content_hash = :hash, note = :note, restored_from_id = :from, lock_version = lock_version + 1, updated_by = :by, updated_date = :now ${DRAFT_ONLY}`,
  FREEZE: `UPDATE dtm_page SET state = 'published', published_by = :by, published_date = :at ${DRAFT_ONLY}`,
  /* The state and time are checked again in the UPDATE itself: whichever server gets there first publishes it, once. */
  FREEZE_DUE: "UPDATE dtm_page SET state = 'published', published_by = updated_by, published_date = :at WHERE id = :id AND kind = 'revision' AND state = 'scheduled' AND publish_at <= :now",
  COPY_LIVE:
    "UPDATE dtm_page SET state = 'published', serve_from_builder = IF(kind = 'saved_section' OR (kind = 'shared_part' AND entry_key IN ('site_header','site_footer')), 1, serve_from_builder), version_no = :version, content = :content, content_bytes = :bytes, content_hash = :hash, note = :note, published_by = :by, published_date = :at, updated_by = :by, updated_date = :now, lock_version = lock_version + 1 WHERE id = :main AND kind <> 'revision' AND parent_id IS NULL",
  SCHEDULE: `UPDATE dtm_page SET state = 'scheduled', publish_at = :at, updated_by = :by, updated_date = :now ${DRAFT_ONLY}`,
  UNSCHEDULE: "UPDATE dtm_page SET state = 'draft', publish_at = NULL, lock_version = lock_version + 1, updated_by = :by, updated_date = :now WHERE parent_id = :main AND version_no = :version AND kind = 'revision' AND state = 'scheduled'",
  DISCARD: `UPDATE dtm_page SET state = 'discarded', updated_by = :by, updated_date = :now ${DRAFT_ONLY}`,
  /* Every version, newest first, read in uq_page_version's own order; never the content. */
  HISTORY:
    "SELECT v.id, v.version_no, v.state, v.note, v.content_bytes, v.content_hash, v.publish_at, v.published_by, v.published_date, v.updated_by, v.updated_date, s.version_no AS restored_from_version FROM dtm_page v LEFT JOIN dtm_page s ON s.id = v.restored_from_id WHERE v.parent_id = :main AND v.kind = 'revision' ORDER BY v.version_no DESC LIMIT :limit OFFSET :offset",
  HISTORY_COUNT: "SELECT COUNT(*) AS total FROM dtm_page WHERE parent_id = :main AND kind = 'revision'",
  VERSION: "SELECT id, version_no, content, content_bytes, content_hash FROM dtm_page WHERE parent_id = :main AND version_no = :version AND kind = 'revision' AND state = 'published'",
  /* P2.1c: any one version of the entry, whatever its state, through uq_page_version (parent_id, version_no). */
  ONE_VERSION:
    "SELECT id, version_no, state, note, content, content_bytes, content_hash, publish_at, published_by, published_date, updated_by, updated_date FROM dtm_page WHERE parent_id = :main AND version_no = :version AND kind = 'revision'",
  /* One version whole, by primary key, once a lighter query has chosen it. */
  BY_ID: "SELECT id, version_no, publish_at, content, content_bytes, content_hash, note, updated_by, published_by, published_date FROM dtm_page WHERE id = :id AND kind = 'revision'",
  LIVE_AT:
    "SELECT id FROM dtm_page WHERE parent_id = :main AND kind = 'revision' AND state = 'published' AND published_date <= :at ORDER BY published_date DESC, version_no DESC LIMIT 1",
  EDITING: "UPDATE dtm_page SET editing_by = :by, editing_since = :now WHERE id = :main AND parent_id IS NULL",
  STOP_EDITING: "UPDATE dtm_page SET editing_by = NULL, editing_since = NULL WHERE id = :main AND parent_id IS NULL AND editing_by = :by",
});

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });
const tokenOf = (draft) => (draft ? `${Number(draft.version_no)}.${Number(draft.lock_version)}` : "none");
const insertIdOf = ([first]) => Number(first && typeof first === "object" ? first.insertId : first);
/* A raw INSERT / UPDATE answers [insertId, affectedRows] or [header, header] depending on the statement; read either. */
const affectedOf = ([a, b]) => {
  for (const x of [b, a]) {
    if (typeof x === "number") return x;
    if (x && x.affectedRows !== undefined) return Number(x.affectedRows);
  }
  return 0;
};
const run = (sql, replacements, transaction) => sequelize.query(sql, { replacements, ...(transaction ? { transaction } : {}) });
const rowsOf = async (sql, replacements) => (await run(sql, replacements))[0];
/* A wall-clock text as a number of milliseconds, only for comparing and adding seconds. */
const wallMs = (wall) => Date.parse(`${wall.replace(" ", "T")}Z`);
const isWall = (value) => typeof value === "string" && WALL.test(value) && !Number.isNaN(wallMs(value)) && new Date(wallMs(value)).toISOString().slice(0, 19).replace("T", " ") === value;

/**
 * The time a version is published at: never at or before the entry's last publish.
 *
 * @param {string} wanted - The wall-clock time asked for.
 * @param {string} last - The main row's published_date as wall-clock text ("" when never published).
 * @returns {string} `wanted`, or one second after `last` when that is later.
 */
const forward = (wanted, last) => (last && last >= wanted ? new Date(wallMs(last) + 1000).toISOString().slice(0, 19).replace("T", " ") : wanted);

/**
 * Checks what names an entry.
 *
 * @param {{kind: string, key: string, name: string, slug: string, contentType: string}} entry - The entry.
 * @returns {(object|null)} A 400 answer, or null when it is fine.
 */
function entryProblem(entry) {
  const good = entry && KINDS.has(entry.kind) && CONTENT_TYPES.has(entry.contentType) && typeof entry.key === "string" && /^[a-z0-9_-]{1,100}$/.test(entry.key);
  return good ? null : fail(400, "validation", "That is not something the page builder keeps versions of.");
}

/* GET_LOCK names stop at 64 characters and a key may be 100, so the name carries a hash of it. */
const lockOf = (entry) => `admin_builder_${crypto.createHash("sha256").update(`${entry.kind}:${entry.key}`).digest("hex").slice(0, 40)}`;
const locked = (entry, work) => withNamedLock(lockOf(entry), BUSY, work);

/**
 * An entry's main row.
 *
 * @param {{kind: string, key: string}} entry - The entry.
 * @returns {Promise<(object|null)>} The row with `published` as wall-clock text, or null before its first save.
 */
async function mainOf(entry) {
  const [row] = await rowsOf(SQL.MAIN, { entry: `${entry.kind}:${entry.key}` });
  return row ? { ...row, id: Number(row.id), published: wallText(row.published_date) } : null;
}

const draftOf = async (main) => (main ? (await rowsOf(SQL.DRAFT, { main: main.id }))[0] || null : null);

/**
 * Publishes every scheduled version of an entry whose time has come. Called under the entry's lock.
 *
 * @param {object} main - The main row from mainOf(); its `published` is moved forward.
 * @param {string} now - The site clock.
 * @returns {Promise<number>} How many versions went live.
 */
async function applyDue(main, now) {
  const due = await rowsOf(SQL.DUE, { main: main.id, now });
  let applied = 0;
  for (const { id } of due) {
    const [row] = await rowsOf(SQL.BY_ID, { id });
    if (!row) continue;
    if (!verifyStored(row)) {
      // Left scheduled and said aloud: damaged content never goes live.
      console.error(`[builder] dtm_page ${row.id}: a scheduled version does not match its hash and was not published`);
      continue;
    }
    const at = forward(wallText(row.publish_at), main.published);
    const done = await sequelize.transaction(async (transaction) => {
      const frozen = await run(SQL.FREEZE_DUE, { id: row.id, now, at }, transaction);
      // Another server published it first: nothing was written here, so there is nothing to undo.
      if (affectedOf(frozen) !== 1) return false;
      const copied = await run(SQL.COPY_LIVE, { main: main.id, version: row.version_no, content: String(row.content), bytes: row.content_bytes, hash: row.content_hash, note: row.note, by: row.updated_by, at, now }, transaction);
      if (affectedOf(copied) !== 1) throw new Error(`dtm_page ${main.id}: the main row was not there to receive version ${row.version_no}`);
      return true;
    });
    if (done) {
      main.published = at;
      main.version_no = row.version_no;
      main.state = "published";
      applied += 1;
    }
  }
  return applied;
}

/**
 * The start of every write, under the entry's lock: the main row, checked, with due versions published.
 *
 * @param {object} entry - The entry.
 * @param {string} now - The site clock.
 * @returns {Promise<{main: (object|null), draft: (object|null), problem: (object|null)}>} The rows, or the refusal.
 */
async function load(entry, now) {
  const main = await mainOf(entry);
  if(entry.kind==='page' && main?.deleted_date)return {main,draft:null,problem:fail(409,"in_bin","Restore this page from the bin before editing it.")};
  if (main && main.content_type !== entry.contentType) return { main, draft: null, problem: fail(409, "wrong_type", WRONG_TYPE) };
  if (main) await applyDue(main, now);
  return { main, draft: await draftOf(main), problem: null };
}

/**
 * The answer for a write the database refused as a double through one of dtm_page's unique keys.
 *
 * @param {Error} error - What the write threw.
 * @returns {(object|null)} The 409 to send, or null when the error is something else.
 */
function doubleRefused(error) {
  const cause = (error && (error.original || error.parent)) || {};
  if (cause.code !== "ER_DUP_ENTRY" && Number(cause.errno) !== 1062) return null;
  const message = String(cause.sqlMessage || cause.message || "");
  if (/uq_page_address/.test(message)) return fail(409, "address_taken", "Another page already uses this address. Choose another address.");
  return fail(409, "changed", CHANGED);
}

const changedAnswer = (draft) => fail(409, "changed", CHANGED, { draft_token: tokenOf(draft), updated_by: draft ? Number(draft.updated_by) : null });
const record = (actor, entry, logType, what, newData) => log.writeActivity({ user: actor.user, logType, description: `${entry.name || entry.key} (${entry.kind}:${entry.key}): ${what} by admin ${actor.id}`, newData: { entry: `${entry.kind}:${entry.key}`, ...newData } });

/**
 * Writes prepared content as the entry's draft: into the open draft, or as a new version (making
 * the main row first, in the same transaction, for the entry's first save).
 *
 * @param {object} entry - The entry.
 * @param {{main: (object|null), draft: (object|null)}} current - The rows, read under the lock.
 * @param {{text: string, bytes: number, hash: string}} prepared - From prepareContent().
 * @param {string} note - The admin's note.
 * @param {(number|null)} from - For a restore, the id of the version it is made from.
 * @param {{id: number}} actor - The signed-in admin.
 * @param {string} now - The site clock.
 * @returns {Promise<({version: number, token: string, created: boolean}|null)>} The draft, or null when it changed meanwhile.
 */
async function writeDraft(entry, current, prepared, note, from, actor, now) {
  const values = { content: prepared.text, bytes: prepared.bytes, hash: prepared.hash, note: String(note || "").slice(0, 255) || null, from, by: actor.id, now };
  const { draft } = current;
  if (draft) {
    const result = await run(SQL.SAVE_DRAFT, { ...values, id: draft.id, revision: draft.lock_version });
    if (affectedOf(result) !== 1) return null;
    return { version: Number(draft.version_no), token: `${Number(draft.version_no)}.${Number(draft.lock_version) + 1}`, created: false };
  }
  const where = { key: entry.key, slug: String(entry.slug || "").slice(0, 500), name: String(entry.name || entry.key).slice(0, 500), type: entry.contentType, now, by: actor.id };
  return sequelize.transaction(async (transaction) => {
    let main = current.main ? current.main.id : null;
    let version = 1;
    if (main) {
      const [[next]] = await run(SQL.NEXT_VERSION, { main }, transaction);
      version = Number(next && next.next) || 1;
    } else {
      main = insertIdOf(await run(SQL.INSERT_MAIN, { ...where, kind: entry.kind, serve: entry.publicOnPublish === true ? 1 : 0 }, transaction));
      // Never a version pointing at no entry: the transaction is undone instead.
      if (!Number.isInteger(main) || main <= 0) throw new Error(`dtm_page gave no id for the main row of ${entry.kind}:${entry.key}`);
    }
    await run(SQL.INSERT_DRAFT, { ...values, ...where, main, version }, transaction);
    return { version, token: `${version}.1`, created: true };
  });
}

/**
 * Stores prepared content as the draft and answers; shared by saveDraft and restore.
 *
 * @returns {Promise<object>} The outcome with the new draft token, or a 409.
 */
async function storeDraft(entry, current, prepared, note, from, actor, now, done) {
  let saved;
  try {
    saved = await writeDraft(entry, current, prepared, note, from, actor, now);
  } catch (error) {
    const refused = doubleRefused(error);
    if (!refused) throw error;
    return refused;
  }
  if (!saved) return changedAnswer(current.draft);
  return done(saved);
}

/**
 * Reserves a new public address and creates its first unpublished draft atomically.
 *
 * @param {{name:string,slug:string}} body - The new page's name and address.
 * @param {{id:number,user:object}} actor - The signed-in editor.
 * @returns {Promise<object>} The entry key and draft marker, or the reason the address is unavailable.
 */
async function createPage({ name, slug }, actor) {
  if (!isBuilderAddress(slug)) return fail(400, "invalid_address", "Choose an available page address of up to 100 characters.");
  const entry = { kind: "page", key: crypto.randomUUID(), name, slug, contentType: "blocks", publicOnPublish: true };
  const prepared = prepareContent({ sections: [{ id: "section-1", type: "section", v: 1, blocks: [{ id: "heading-1", type: "heading", v: 1, props: { text: name, level: 1 } }] }] });
  return withNamedLock(ADDRESS_LOCK, BUSY, async () => {
    const [redirect] = await rowsOf(REDIRECT_AT, { from: `/${slug}` });
    if (redirect) return fail(409, "address_taken", "A redirect already uses this address. Choose another address.");
    return storeDraft(entry, { main: null, draft: null }, prepared, "", null, actor, siteNow(new Date()), async (saved) => {
      await record(actor, entry, "Builder page created", "the first draft was created", { version: saved.version });
      return ok("Page created as a draft.", "builder_page_created", { key: entry.key, address: `/${slug}`, draft_token: saved.token, version: saved.version });
    });
  });
}

/**
 * What the editor opens with: the live version number, the open draft's token, the scheduled
 * versions and whether another admin is editing. Versions that have fallen due go live first.
 *
 * @param {object} entry - The entry.
 * @param {{id: number}} actor - The signed-in admin.
 * @param {{now?: Date}} [options] - The moment, for tests.
 * @returns {Promise<object>} The state.
 */
async function open(entry, actor, { now = new Date() } = {}) {
  const problem = entryProblem(entry);
  if (problem) return problem;
  const clock = siteNow(now);
  let main = await mainOf(entry);
  if (main && !main.deleted_date && main.content_type === entry.contentType && (await rowsOf(SQL.DUE, { main: main.id, now: clock })).length) {
    // A busy lock means another request is publishing them right now; this one just reads on.
    await locked(entry, () => applyDue(main, clock));
    main = await mainOf(entry);
  }
  if (!main) return ok("Not saved yet.", "builder_entry", { exists: false, state: "unpublished", live_version: 0, content_type: entry.contentType, draft: null, draft_token: "none", scheduled: [], editing: null });
  const [draft, scheduled] = await Promise.all([draftOf(main), rowsOf(SQL.SCHEDULED, { main: main.id })]);
  const since = wallText(main.editing_since);
  const editing = main.editing_by && Number(main.editing_by) !== Number(actor.id) && since && wallMs(clock) - wallMs(since) <= EDITING_SECONDS * 1000 ? { by: Number(main.editing_by), since } : null;
  return ok("Opened.", "builder_entry", {
    exists: true,
    in_bin:Boolean(main.deleted_date),
    name: main.name,
    address: typeof main.slug === "string" ? `/${main.slug}` : null,
    serve_from_builder: Number(main.serve_from_builder) === 1,
    state: main.state,
    live_version: Number(main.version_no),
    content_type: main.content_type,
    draft: draft ? { version: Number(draft.version_no), bytes: Number(draft.content_bytes), hash: draft.content_hash, note: draft.note, updated_by: Number(draft.updated_by), updated_date: wallText(draft.updated_date) } : null,
    draft_token: tokenOf(draft),
    scheduled: scheduled.map((row) => ({ version: Number(row.version_no), publish_at: wallText(row.publish_at), note: row.note })),
    editing,
  });
}

/**
 * Saves (or autosaves) the entry's content as its one open draft. Nothing is shown until it is published.
 *
 * @param {object} entry - The entry.
 * @param {{draft_token: string, content: *, note: string}} body - The token the editor holds ("none" for no draft) and the content.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {{now?: Date}} [options] - The moment, for tests.
 * @returns {Promise<object>} The outcome, with the new draft token and any size warning.
 */
async function saveDraft(entry, body, actor, { now = new Date() } = {}) {
  const invalid = entryProblem(entry);
  if (invalid) return invalid;
  const prepared = prepareContent(body.content);
  if (!prepared.ok) return fail(prepared.code === "too_large" || prepared.code === "section_too_large" ? 413 : 400, prepared.code, prepared.message);
  const clock = siteNow(now);
  return locked(entry, async () => {
    const current = await load(entry, clock);
    if (current.problem) return current.problem;
    if (!current.main && LIBRARY_KINDS.has(entry.kind)) return fail(404, "not_found", NOT_IN_LIBRARY);
    if (tokenOf(current.draft) !== body.draft_token) return changedAnswer(current.draft);
    return storeDraft(entry, current, prepared, body.note, null, actor, clock, async (saved) => {
      // Only a new version is written to the activity log: an autosave every few seconds would flood it.
      if (saved.created) await record(actor, entry, "Builder draft started", `draft version ${saved.version} started`, { version: saved.version });
      return ok("Draft saved.", "builder_draft_saved", { draft_token: saved.token, version: saved.version, bytes: prepared.bytes, hash: prepared.hash, warning: prepared.warning });
    });
  });
}

/**
 * Publishes the open draft: frozen as a version and copied into the main row, in one transaction.
 *
 * @param {object} entry - The entry.
 * @param {string} token - The draft the admin reviewed ("<version>.<revision>").
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {{now?: Date, check?: Function}} [options] - The moment, for tests; and a check run on the stored
 *   draft, which answers null or the refusal to send (the block checker's full check).
 * @returns {Promise<object>} The outcome, with the published version and its time.
 */
async function publish(entry, token, actor, { now = new Date(), check } = {}) {
  const invalid = entryProblem(entry);
  if (invalid) return invalid;
  const clock = siteNow(now);
  return locked(entry, async () => {
    const { main, draft, problem } = await load(entry, clock);
    if (problem) return problem;
    if (!draft) return fail(404, "no_draft", "There is no draft to publish.");
    if (tokenOf(draft) !== token) return changedAnswer(draft);
    if (!verifyStored(draft)) return fail(409, "damaged", DAMAGED);
    const refused = check ? check(JSON.parse(String(draft.content))) : null;
    if (refused) return refused;
    const at = forward(clock, main.published);
    const version = Number(draft.version_no);
    const published = await sequelize.transaction(async (transaction) => {
      const frozen = await run(SQL.FREEZE, { id: draft.id, revision: draft.lock_version, by: actor.id, at }, transaction);
      // Someone else's publish got there first: nothing was written here.
      if (affectedOf(frozen) !== 1) return false;
      const copied = await run(SQL.COPY_LIVE, { main: main.id, version, content: String(draft.content), bytes: draft.content_bytes, hash: draft.content_hash, note: draft.note, by: actor.id, at, now: clock }, transaction);
      // Both or neither: the frozen version is undone with it.
      if (affectedOf(copied) !== 1) throw new Error(`dtm_page ${main.id}: the main row was not there to receive version ${version}`);
      return true;
    });
    if (!published) return changedAnswer(null);
    await record(actor, entry, "Builder version published", `version ${version} published`, { version, published_date: at });
    return ok("Published.", "builder_published", { version, published_date: at });
  });
}

/**
 * Sets the open draft to go live at a Sydney date and time. It stops being the open draft.
 *
 * @param {object} entry - The entry.
 * @param {{draft_token: string, publish_at: string}} body - The draft and "YYYY-MM-DD HH:mm:ss" on the Sydney clock.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {{now?: Date, check?: Function}} [options] - The moment, for tests; and the same check publish runs: a
 *   scheduled version goes live by itself, so it must be complete now.
 * @returns {Promise<object>} The outcome.
 */
async function schedule(entry, body, actor, { now = new Date(), check } = {}) {
  const invalid = entryProblem(entry);
  if (invalid) return invalid;
  const clock = siteNow(now);
  if (!isWall(body.publish_at) || body.publish_at <= clock) return fail(400, "validation", "Choose a date and time in the future (Sydney time).", { field: "publish_at" });
  return locked(entry, async () => {
    const { draft, problem } = await load(entry, clock);
    if (problem) return problem;
    if (!draft) return fail(404, "no_draft", "There is no draft to schedule.");
    if (tokenOf(draft) !== body.draft_token) return changedAnswer(draft);
    if (!verifyStored(draft)) return fail(409, "damaged", DAMAGED);
    const refused = check ? check(JSON.parse(String(draft.content))) : null;
    if (refused) return refused;
    const result = await run(SQL.SCHEDULE, { id: draft.id, revision: draft.lock_version, at: body.publish_at, by: actor.id, now: clock });
    if (affectedOf(result) !== 1) return changedAnswer(null);
    const version = Number(draft.version_no);
    await record(actor, entry, "Builder version scheduled", `version ${version} scheduled for ${body.publish_at}`, { version, publish_at: body.publish_at });
    return ok(`Scheduled for ${body.publish_at} (Sydney time).`, "builder_scheduled", { version, publish_at: body.publish_at, draft_token: "none" });
  });
}

/**
 * Cancels a schedule before its time: the version becomes the open draft again.
 *
 * @param {object} entry - The entry.
 * @param {number} version - The scheduled version.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {{now?: Date}} [options] - The moment, for tests.
 * @returns {Promise<object>} The outcome with the draft's token; 409 while another draft is open; 404 when it is not scheduled (any more).
 */
async function cancelSchedule(entry, version, actor, { now = new Date() } = {}) {
  const invalid = entryProblem(entry);
  if (invalid) return invalid;
  const clock = siteNow(now);
  return locked(entry, async () => {
    const { main, draft, problem } = await load(entry, clock);
    if (problem) return problem;
    if (draft) return fail(409, "draft_open", "Another draft is open. Publish or discard it first, then cancel this schedule.");
    let result;
    try {
      result = main ? await run(SQL.UNSCHEDULE, { main: main.id, version: Number(version), by: actor.id, now: clock }) : [0, 0];
    } catch (error) {
      if (!doubleRefused(error)) throw error;
      return fail(409, "draft_open", "Another draft is open. Publish or discard it first, then cancel this schedule.");
    }
    if (affectedOf(result) !== 1) return fail(404, "not_scheduled", "That version is not scheduled. It may already have gone live.");
    await record(actor, entry, "Builder schedule cancelled", `the schedule of version ${Number(version)} cancelled`, { version: Number(version) });
    return ok("The schedule was cancelled. The version is a draft again.", "builder_schedule_cancelled", { version: Number(version), draft_token: tokenOf(await draftOf(main)) });
  });
}

/**
 * Throws the open draft away (kept as 'discarded'); the live version stays.
 *
 * @param {object} entry - The entry.
 * @param {string} token - The draft's token.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {{now?: Date}} [options] - The moment, for tests.
 * @returns {Promise<object>} The outcome.
 */
async function discard(entry, token, actor, { now = new Date() } = {}) {
  const invalid = entryProblem(entry);
  if (invalid) return invalid;
  const clock = siteNow(now);
  return locked(entry, async () => {
    const { draft, problem } = await load(entry, clock);
    if (problem) return problem;
    if (!draft) return fail(404, "no_draft", "There is no draft to discard.");
    if (tokenOf(draft) !== token) return changedAnswer(draft);
    const result = await run(SQL.DISCARD, { id: draft.id, revision: draft.lock_version, by: actor.id, now: clock });
    if (affectedOf(result) !== 1) return changedAnswer(null);
    await record(actor, entry, "Builder draft discarded", `draft version ${Number(draft.version_no)} discarded`, { version: Number(draft.version_no) });
    return ok("The draft was discarded.", "builder_draft_discarded", { draft_token: "none" });
  });
}

/**
 * Makes the draft from an earlier published version, byte for byte. Nothing in the history changes
 * and nothing is published.
 *
 * @param {object} entry - The entry.
 * @param {{draft_token: string, version: number}} body - The editor's token and the version to restore.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {{now?: Date}} [options] - The moment, for tests.
 * @returns {Promise<object>} The outcome, with the new draft token.
 */
async function restore(entry, body, actor, { now = new Date() } = {}) {
  const invalid = entryProblem(entry);
  if (invalid) return invalid;
  const clock = siteNow(now);
  return locked(entry, async () => {
    const current = await load(entry, clock);
    if (current.problem) return current.problem;
    if (tokenOf(current.draft) !== body.draft_token) return changedAnswer(current.draft);
    const [source] = current.main ? await rowsOf(SQL.VERSION, { main: current.main.id, version: Number(body.version) }) : [];
    if (!source) return fail(404, "not_found", "That version can't be found.");
    if (!verifyStored(source)) return fail(409, "damaged", DAMAGED);
    const prepared = { text: String(source.content), bytes: Number(source.content_bytes), hash: source.content_hash };
    return storeDraft(entry, current, prepared, `Restored from version ${Number(source.version_no)}`, Number(source.id), actor, clock, async (saved) => {
      await record(actor, entry, "Builder draft restored", `draft version ${saved.version} made from version ${Number(source.version_no)}`, { version: saved.version, from: Number(source.version_no) });
      return ok(`A draft was made from version ${Number(source.version_no)}. Check it, then publish it.`, "builder_draft_restored", { draft_token: saved.token, version: saved.version });
    });
  });
}

/**
 * What the admin is told about a version, besides its content.
 *
 * @param {object} row - The version's row.
 * @param {object} main - The entry's main row (its version_no is the live version).
 * @returns {object} The version's number, state, note, size, fingerprint, and who did what when.
 */
const factsOf = (row, main) => ({
  version: Number(row.version_no),
  state: row.state,
  is_live: row.state === "published" && Number(row.version_no) === Number(main.version_no),
  note: row.note,
  bytes: Number(row.content_bytes),
  hash: row.content_hash,
  publish_at: wallText(row.publish_at) || null,
  published_by: row.published_by === null || row.published_by === undefined ? null : Number(row.published_by),
  published_date: wallText(row.published_date) || null,
  updated_by: Number(row.updated_by),
  updated_date: wallText(row.updated_date),
});

/**
 * One version of the entry, in whatever state it is, checked against its fingerprint.
 *
 * @param {(object|null)} main - The entry's main row, or null before its first save.
 * @param {number} number - The version's number.
 * @param {string} field - The name the admin gave it ("version", "from" or "to"), said when it is missing.
 * @returns {Promise<({row: object}|{problem: object})>} The row, or the answer to send instead.
 */
async function versionRow(main, number, field) {
  const [row] = main ? await rowsOf(SQL.ONE_VERSION, { main: main.id, version: Number(number) }) : [];
  if (!row) return { problem: fail(404, "not_found", "That version can't be found.", { field }) };
  // Content that no longer matches its fingerprint is never sent, nor compared.
  if (!verifyStored(row)) return { problem: fail(409, "damaged", DAMAGED) };
  return { row };
}

/**
 * One version whole: a draft, a scheduled, a published or a discarded one (design 12.4, "view any revision").
 *
 * @param {object} entry - The entry.
 * @param {number} number - The version's number.
 * @returns {Promise<object>} The version with its content.
 */
async function readVersion(entry, number) {
  const invalid = entryProblem(entry);
  if (invalid) return invalid;
  const main = await mainOf(entry);
  const found = await versionRow(main, number, "version");
  if (found.problem) return found.problem;
  return ok("Fetched.", "builder_version", { ...factsOf(found.row, main), content: JSON.parse(String(found.row.content)) });
}

/**
 * Two versions of the entry compared (design 12.5): which blocks were added, removed, changed and moved, or
 * which fields changed in a screen's words or a component's definition. Their content is not sent.
 *
 * @param {object} entry - The entry.
 * @param {number} from - The earlier version's number (any two versions may be compared, in either order).
 * @param {number} to - The later version's number.
 * @returns {Promise<object>} Both versions' facts, whether they are the same, the counts and the changes.
 */
async function compare(entry, from, to) {
  const invalid = entryProblem(entry);
  if (invalid) return invalid;
  const main = await mainOf(entry);
  const [a, b] = await Promise.all([versionRow(main, from, "from"), versionRow(main, to, "to")]);
  if (a.problem || b.problem) return a.problem || b.problem;
  const short = (row) => ({ version: Number(row.version_no), state: row.state, bytes: Number(row.content_bytes), hash: row.content_hash });
  // The stored type decides how the content reads, whatever the address says it should be.
  const mode = main.content_type === "blocks" ? "blocks" : "fields";
  const result = compareContent(mode, JSON.parse(String(a.row.content)), JSON.parse(String(b.row.content)));
  return ok("Compared.", "builder_compare", { from: short(a.row), to: short(b.row), same: a.row.content_hash === b.row.content_hash, ...result });
}

/**
 * The entry's versions, newest first, a page at a time, without their content.
 *
 * @param {object} entry - The entry.
 * @param {{page: number, perPage: number}} paging - The page asked for.
 * @returns {Promise<object>} `rows`, `total`, `page` and `per_page`.
 */
async function history(entry, { page, perPage }) {
  const invalid = entryProblem(entry);
  if (invalid) return invalid;
  const main = await mainOf(entry);
  if (!main) return ok("No versions yet.", "builder_versions", { rows: [], total: 0, page, per_page: perPage });
  const [found, [count]] = await Promise.all([rowsOf(SQL.HISTORY, { main: main.id, limit: perPage, offset: (page - 1) * perPage }), rowsOf(SQL.HISTORY_COUNT, { main: main.id })]);
  const rows = found.map((row) => ({
    ...factsOf(row, main),
    restored_from_version: row.restored_from_version === null || row.restored_from_version === undefined ? null : Number(row.restored_from_version),
  }));
  return ok("Fetched.", "builder_versions", { rows, total: Number(count && count.total) || 0, page, per_page: perPage });
}

/**
 * What was live at a moment: the version with the latest published_date at or before it.
 *
 * @param {object} entry - The entry.
 * @param {string} at - "YYYY-MM-DD HH:mm:ss" on the Sydney clock.
 * @returns {Promise<object>} The version with its content (data null when nothing was live yet).
 */
async function liveAt(entry, at) {
  const invalid = entryProblem(entry);
  if (invalid) return invalid;
  if (!isWall(at)) return fail(400, "validation", "Give the moment as a date and time (Sydney time).", { field: "at" });
  const main = await mainOf(entry);
  const [chosen] = main ? await rowsOf(SQL.LIVE_AT, { main: main.id, at }) : [];
  const [row] = chosen ? await rowsOf(SQL.BY_ID, { id: chosen.id }) : [];
  if (!row) return ok("Nothing was live at that moment.", "builder_live_at", null);
  if (!verifyStored(row)) return fail(409, "damaged", DAMAGED);
  return ok("Fetched.", "builder_live_at", { version: Number(row.version_no), published_date: wallText(row.published_date), published_by: Number(row.published_by), note: row.note, hash: row.content_hash, content: JSON.parse(String(row.content)) });
}

/**
 * Says the admin has the entry open in the editor (sent again every so often while it is open).
 *
 * @param {object} entry - The entry.
 * @param {{id: number}} actor - The signed-in admin.
 * @param {{now?: Date}} [options] - The moment, for tests.
 * @returns {Promise<object>} The outcome.
 */
async function markEditing(entry, actor, { now = new Date() } = {}) {
  const invalid = entryProblem(entry);
  if (invalid) return invalid;
  const main = await mainOf(entry);
  if (main) await run(SQL.EDITING, { main: main.id, by: actor.id, now: siteNow(now) });
  return ok("Noted.", "builder_editing", null);
}

/**
 * Takes the admin's own "is editing" notice down (the editor was closed). Another admin's stays.
 *
 * @param {object} entry - The entry.
 * @param {{id: number}} actor - The signed-in admin.
 * @returns {Promise<object>} The outcome.
 */
async function stopEditing(entry, actor) {
  const invalid = entryProblem(entry);
  if (invalid) return invalid;
  const main = await mainOf(entry);
  if (main) await run(SQL.STOP_EDITING, { main: main.id, by: actor.id });
  return ok("Noted.", "builder_editing", null);
}

/**
 * Checks the page and both revisions under the same lock used by Save and Publish.
 *
 * @param {object} entry - Page identity.
 * @param {object} body - Revisions shown when the action was confirmed.
 * @param {string} now - Sydney wall clock.
 * @param {boolean} permanent - Refuse scheduled releases and leave active pages untouched.
 * @returns {Promise<object>} The locked page, draft or a refusal.
 */
async function changeablePage(entry, body, now, permanent = false) {
  const main = await mainOf(entry);
  if (!main || main.content_type !== "blocks") return { problem: fail(404, "not_found", "This managed page could not be found.") };
  if (!removablePage(main.entry_key || entry.key, main.slug)) {
    return { problem: fail(403, "protected_page", "The homepage and built-in pages must stay available.") };
  }
  if (!permanent && !main.deleted_date) await applyDue(main, now);
  const draft = await draftOf(main);
  if (tokenOf(draft) !== body.draft_token || Number(main.version_no) !== body.live_version) return { problem: changedAnswer(draft) };
  if ((await rowsOf(SQL.SCHEDULED, { main: main.id })).length && (permanent || !main.deleted_date)) {
    return { problem: fail(409, "schedule_pending", "Cancel the scheduled publication before taking this page offline.") };
  }
  return { main, draft };
}

/**
 * Switches a published page back to a private draft, preserving any newer work.
 *
 * @param {string} key - Page key.
 * @param {object} body - Confirmed draft token and live version.
 * @param {object} actor - Admin with publication access.
 * @returns {Promise<object>} The retained or copied draft token.
 */
async function unpublishPage(key, body, actor) {
  const entry = { kind: "page", key, contentType: "blocks" };
  return locked(entry, async () => {
    const now = siteNow(new Date());
    const { main, draft, problem } = await changeablePage(entry, body, now);
    if (problem) return problem;
    if (main.deleted_date || main.state !== "published" || !body.live_version) return changedAnswer(draft);
    const [source] = draft ? [] : await rowsOf(SQL.VERSION, { main: main.id, version: body.live_version });
    if (!draft && (!source || !verifyStored(source))) return fail(409, "damaged", DAMAGED);
    const token = await sequelize.transaction(async transaction => {
      // Withdraw first so a concurrent update cannot leave a new draft beside an unchanged public page.
      const result = await run(SQL.UNPUBLISH, { id: main.id, version: body.live_version, now, by: actor.id }, transaction);
      if (affectedOf(result) !== 1) return null;
      if (draft) return tokenOf(draft);
      const [[next]] = await run(SQL.NEXT_VERSION, { main: main.id }, transaction);
      const version = Number(next.next);
      await run(SQL.INSERT_DRAFT, {
        key, main: main.id, slug: main.slug, name: main.name, type: "blocks", version, by: actor.id, now,
        content: String(source.content), bytes: source.content_bytes, hash: source.content_hash, from: source.id,
        note: "Switched to draft from version " + body.live_version,
      }, transaction);
      return version + ".1";
    });
    if (!token) return changedAnswer(draft);
    await record(actor, entry, "Builder page switched to draft", main.name, { id: main.id, version: body.live_version });
    return ok("Page switched to draft.", "builder_page_unpublished", { draft_token: token, live_version: 0 });
  });
}

/**
 * Moves a managed page into or out of the bin while retaining every revision.
 *
 * @param {string} key - Page key.
 * @param {object} body - Requested location and confirmed revisions.
 * @param {object} actor - Admin with publication access.
 * @returns {Promise<object>} Updated location or a conflict.
 */
async function setPageBin(key, body, actor) {
  const entry = { kind: "page", key, contentType: "blocks" };
  return locked(entry, async () => {
    const now = siteNow(new Date());
    const { main, draft, problem } = await changeablePage(entry, body, now);
    if (problem) return problem;
    if (Boolean(main.deleted_date) === body.in_bin) return ok("Page is already in the selected location.", "builder_page_location", { in_bin: body.in_bin });
    const result = await run(body.in_bin ? SQL.BIN_PAGE : SQL.RESTORE_PAGE, { id: main.id, by: actor.id, now });
    if (affectedOf(result) !== 1) return changedAnswer(draft);
    await record(actor, entry, body.in_bin ? "Builder page moved to bin" : "Builder page restored", main.name, { id: main.id });
    return ok(body.in_bin ? "Page moved to Trash." : "Page restored.", "builder_page_location", { in_bin: body.in_bin });
  });
}

/**
 * Permanently removes a custom page from Trash without affecting other pages or media.
 *
 * @param {string} key - Page key in the original confirmation.
 * @param {object} body - Confirmed page ID, Trash date and revisions.
 * @param {object} actor - Admin with publication access.
 * @returns {Promise<object>} Completion or the reason the page must stay in Trash.
 */
async function deletePermanently(key, body, actor) {
  if (body.confirm !== true) return fail(422, "confirmation_required", "Confirm permanent deletion first.");
  const entry = { kind: "page", key, contentType: "blocks" };
  return withNamedLocks([ADDRESS_LOCK, lockOf(entry)], BUSY, async () => {
    const { main, problem } = await changeablePage(entry, body, siteNow(new Date()), true);
    if (problem) return problem;
    const stale = fail(409, "trash_changed", "This page has changed. Refresh Trash before deleting it.");
    if (!main.deleted_date || main.id !== body.page_id || wallText(main.deleted_date) !== body.trashed_at) return stale;
    const params = { main: main.id, key, trashed: body.trashed_at, version: body.live_version, path: "/" + main.slug.replace(/^\/+/, "") };
    if ((await rowsOf(SQL.PAGE_REDIRECT, params)).length) {
      return fail(409, "redirect_target", "Update any redirects pointing to this page before deleting it.");
    }
    const removed = await sequelize.transaction(async transaction => {
      const [[row]] = await run(SQL.LOCK_TRASH, params, transaction);
      if (!row) return false;
      await run(SQL.DELETE_REVISIONS, params, transaction);
      const result = await run(SQL.DELETE_PAGE, params, transaction);
      if (affectedOf(result) !== 1) throw new Error("Could not remove the locked page from Trash.");
      return true;
    });
    if (!removed) return stale;
    await record(actor, entry, "Builder page permanently deleted", main.name, { id: main.id });
    return ok("Page permanently deleted.", "builder_page_deleted", { id: main.id });
  });
}

module.exports = { deletePermanently, unpublishPage, setPageBin, SQL, EDITING_SECONDS, KINDS, LIBRARY_KINDS, affectedOf, insertIdOf, createPage, open, history, readVersion, compare, saveDraft, publish, schedule, cancelSchedule, discard, restore, liveAt, markEditing, stopEditing };
