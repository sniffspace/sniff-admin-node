// Page builder P2.1f (10 December 2026), design sections 7.1, 7.4 to 7.6 and scenarios CO2, CO7, CO8: the library of
// components, templates and Saved sections. Each is a dtm_page main row of its kind; its versions are kept by the
// version engine (builder.versions.js) like a page's, through /api/builder/:kind/:key.
// The library is the only place one is made, so each gets its name and key under the naming rules (7.1):
//   - the key is the name in snake case and never changes, because pages use it;
//   - a key holding the word copy, block or section is refused (it says nothing about what the thing is);
//   - a name or key another entry of the same kind has, in the bin too, is refused;
//   - a page's name in the name is warned about, never refused.
// A Saved section a page or a template shows can't go in the bin (CO2). A template is copied into a new page and
// never shown by one (CO8), so nothing uses it. Pages can't hold a component until Phase 5, which adds that check.
// Every change runs under one named lock, so two admins can't take the same name at the same moment.
const { sequelize } = require("../../bootstrap/database");
const log = require("../../helpers/log.helper");
const { siteNow } = require("../../helpers/clock.helper");
const { searchWords, wordGroups } = require("../../helpers/search.helper");
const { wallText } = require("../../helpers/db-date.helper");
const { withNamedLock } = require("../../helpers/lock.helper");
const { PAGES } = require("../pages/pages.registry");
const versions = require("./builder.versions");
const {checkBlocks}=require("./builder.blocks");
const {checkOptions}=require("./builder.config");
const {prepareContent}=require("./builder.content");

const { affectedOf, LIBRARY_KINDS } = versions;
const LOCK = "builder_library";
const BUSY = "Someone else is changing the library right now. Please try again in a moment.";
const CONTENT_TYPE = Object.freeze({ component: "definition", template: "blocks", saved_section: "blocks" });
/* How each kind is named in a sentence, then at the start of one. */
const LABEL = Object.freeze({ component: ["component", "Component"], template: ["template", "Template"], saved_section: ["Saved section", "Saved section"] });
/* Words that say nothing about what a thing is (7.1 rule 5). */
const EMPTY_WORDS = new Set(["copy", "copies", "block", "blocks", "section", "sections"]);
/* Letters that do not split into a letter and an accent. */
const PLAIN = Object.freeze({ ß: "ss", æ: "ae", ø: "o", œ: "oe", ð: "d", þ: "th" });
const MOST_NAMES = 10;

/* The main row and its open draft (through uq_page_open_draft); never the content, which can be 12 MB. */
const COLUMNS = "p.id, p.kind, p.entry_key, p.name, p.description, p.state, p.version_no, p.content_type, p.updated_by, p.updated_date, p.deleted_date, d.version_no AS draft_version";
const JOIN = "FROM dtm_page p LEFT JOIN dtm_page d ON d.open_draft_of = p.id";
/* The engine's own insert, with the description filled in: the old site's columns keep the very defaults it gives. */
const ENGINE_INSERT = "NULL, :slug, :name, ''";
if (!versions.SQL.INSERT_MAIN.includes(ENGINE_INSERT)) throw new Error("builder.library: the version engine's INSERT_MAIN changed; check the library's INSERT");
/* Whether page content shows a Saved section: "saved_section" and its key in quotes. Both are only a first sift. */
const SHOWS_SAVED = "LIKE '%saved!_section%' ESCAPE '!' AND {c} LIKE :key ESCAPE '!'";

const SQL = Object.freeze({
  LIST_SELECT: `SELECT ${COLUMNS} ${JOIN}`,
  LIST_COUNT: "SELECT COUNT(*) AS total FROM dtm_page p",
  /* Through uq_page_main_entry. */
  BY_ENTRY: `SELECT ${COLUMNS} ${JOIN} WHERE p.main_entry = :entry`,
  /* Through idx_page_kind; the name's collation ignores case. The entry's own name is not "taken". */
  NAME_TAKEN: "SELECT entry_key, name, deleted_date FROM dtm_page WHERE kind = :kind AND name = :name AND entry_key <> :key LIMIT 1",
  /* Every page's key and name, in the bin too, for the warning (idx_page_kind). */
  PAGE_NAMES: "SELECT entry_key, name FROM dtm_page WHERE kind = 'page'",
  INSERT: versions.SQL.INSERT_MAIN.replace(ENGINE_INSERT, "NULL, '', :name, :description"),
  /* Through uq_page_main_entry; only an entry that is not in the bin is changed or moved to it. */
  CHANGE: "UPDATE dtm_page SET name = :name, description = :description, updated_by = :by, updated_date = :now WHERE main_entry = :entry AND deleted_date IS NULL",
  BIN: "UPDATE dtm_page SET deleted_date = :now, updated_by = :by, updated_date = :now WHERE main_entry = :entry AND deleted_date IS NULL",
  RESTORE: "UPDATE dtm_page SET deleted_date = NULL, updated_by = :by, updated_date = :now WHERE main_entry = :entry AND deleted_date IS NOT NULL",
  /* Where a Saved section is used. Content is read only to be checked, so the index is named: only the rows that can
     show one are read. First a page's or a template's live content (idx_page_kind), */
  USED_MAIN: `SELECT id, kind, entry_key, name, deleted_date, content FROM dtm_page FORCE INDEX (idx_page_kind) WHERE kind IN ('page', 'template', 'shared_part') AND parent_id IS NULL AND (content ${SHOWS_SAVED.replace("{c}", "content")} OR (content_type = 'edits' AND content LIKE '%saved!_section%' ESCAPE '!'))`,
  /* then their open drafts and scheduled versions (idx_page_schedule), never the published history, which only grows.
     These run only when an admin asks, or bins a Saved section. */
  USED_VERSIONS: `SELECT m.id, m.kind, m.entry_key, m.name, m.deleted_date, v.state, v.version_no, v.content FROM dtm_page v FORCE INDEX (idx_page_schedule) JOIN dtm_page m ON m.id = v.parent_id AND m.kind IN ('page', 'template', 'shared_part') WHERE v.kind = 'revision' AND v.state IN ('draft', 'scheduled') AND (v.content ${SHOWS_SAVED.replace("{c}", "v.content")} OR (m.content_type = 'edits' AND v.content LIKE '%saved!_section%' ESCAPE '!'))`,
});

/* The list's columns, each sorted on the server; every order ends on the id so paging never repeats a row. */
const SORTS = Object.freeze({ name: "p.name", key: "p.entry_key", state: "p.state", live_version: "p.version_no", updated_date: "p.updated_date" });

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });
const run = (sql, replacements) => sequelize.query(sql, { replacements });
const rowsOf = async (sql, replacements) => (await run(sql, replacements))[0];
const wallOrNull = (value) => wallText(value) || null;
const isTaken = (error) => Boolean(error && (error.name === "SequelizeUniqueConstraintError" || (error.original && error.original.code === "ER_DUP_ENTRY") || /Duplicate entry/.test(String(error.message))));
const notFound = (kind) => fail(404, "not_found", `That ${LABEL[kind][0]} can't be found.`);
const plural = (n) => (n === 1 ? "page or template" : "pages or templates");

/**
 * The key a name gives: lower case, accents taken off, and every run of other characters one underscore.
 *
 * @param {string} name - The name, as checked by the validator.
 * @returns {string} The key, for example "image_and_text_rows".
 */
function keyOf(name) {
  return String(name)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[ßæøœðþ]/g, (c) => PLAIN[c])
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

const wordsOf = (text) => keyOf(text).split("_").filter(Boolean);
const holds = (words, run) => run.length > 0 && words.some((_, i) => run.every((word, j) => words[i + j] === word));

/**
 * The LIKE pattern that sifts content for one Saved section: its key in quotes, with ! escaping _ and %.
 *
 * @param {string} key - The Saved section's key.
 * @returns {string} The bound pattern.
 */
const usedPattern = (key) => `%"${String(key).replace(/[!%_]/g, (c) => `!${c}`)}"%`;

/**
 * One library entry as the admin sees it.
 *
 * @param {object} row - A row read with COLUMNS.
 * @returns {object} The entry.
 */
function entryOf(row) {
  const deleted = wallOrNull(row.deleted_date);
  return {
    id: Number(row.id),
    kind: row.kind,
    key: row.entry_key,
    name: row.name,
    description: row.description || "",
    state: row.state,
    live_version: Number(row.version_no) || 0,
    draft_version: row.draft_version === null || row.draft_version === undefined ? null : Number(row.draft_version),
    updated_by: row.updated_by === null || row.updated_by === undefined ? null : Number(row.updated_by),
    updated_date: wallOrNull(row.updated_date),
    in_bin: Boolean(deleted),
    deleted_date: deleted,
  };
}

/**
 * One entry, read whole.
 *
 * @param {string} kind - component, template or saved_section.
 * @param {string} key - The entry's key.
 * @returns {Promise<(object|null)>} The entry, or null.
 */
async function read(kind, key) {
  const [row] = await rowsOf(SQL.BY_ENTRY, { entry: `${kind}:${key}` });
  return row ? entryOf(row) : null;
}

/**
 * What an entry is, for the activity log: never more than its own fields.
 *
 * @param {object} entry - From entryOf().
 * @returns {object} The facts logged.
 */
const facts = (entry) => ({ kind: entry.kind, key: entry.key, name: entry.name, description: entry.description, state: entry.state, in_bin: entry.in_bin });

/**
 * Writes one change to the activity log.
 *
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {string} logType - What happened.
 * @param {string} what - The words after the entry, for example "added".
 * @param {object} now - The entry after the change.
 * @param {(object|null)} [before] - The entry before it, for a change.
 * @returns {Promise<void>} Settles when written.
 */
const record = (actor, logType, what, now, before = null) =>
  log.writeActivity({ user: actor.user, logType, description: `${LABEL[now.kind][1]} ${now.key} "${now.name}": ${what} by admin ${actor.id}`, newData: facts(now), oldData: before ? facts(before) : null });

/**
 * The first word of a key that says nothing about what the thing is.
 *
 * @param {string} key - The key.
 * @returns {(string|null)} The word, or null.
 */
const emptyWordOf = (key) => key.split("_").find((word) => EMPTY_WORDS.has(word)) || null;

/**
 * Warnings for a key that holds a page's name or key (7.1 rule 6): a name says what a thing is, never where it is used.
 *
 * @param {string} key - The new entry's key.
 * @returns {Promise<string[]>} One warning per page name, each once.
 */
async function pageWarnings(key) {
  const words = key.split("_");
  const stored = await rowsOf(SQL.PAGE_NAMES, {});
  const pages = [...PAGES.map((page) => ({ key: page.key, name: page.name })), ...stored.map((row) => ({ key: row.entry_key || "", name: row.name || "" }))];
  const seen = new Set();
  const warnings = [];
  for (const page of pages) {
    const label = String(page.name || page.key).trim();
    if (!label || seen.has(label.toLowerCase())) continue;
    if (holds(words, wordsOf(page.name)) || holds(words, wordsOf(page.key))) {
      seen.add(label.toLowerCase());
      warnings.push(`"${label}" is the name of a page. A name says what it is, never which page uses it.`);
    }
  }
  return warnings;
}

/**
 * Whether stored content shows a Saved section, read the way sniff-node reads it: an entry beside the sections.
 *
 * @param {string} content - The stored content.
 * @param {string} key - The Saved section's key.
 * @returns {boolean} True when it does.
 */
function showsSaved(content, key) {
  let parsed;
  try {
    parsed = JSON.parse(content);
    if (Array.isArray(parsed)) {
      const field = parsed.find(edit => edit?.path === "page/builder_layout" && edit.format === "layout");
      if (!field) return false;
      parsed = { sections: JSON.parse(field.value).blocks };
    }
  } catch {
    // Content sniff-node can't read shows nothing at all, so it shows no Saved section either.
    return false;
  }
  const sections = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.sections : null;
  return Array.isArray(sections) && sections.some((part) => part && typeof part === "object" && part.type === "saved_section" && part.props && part.props.key === key);
}

/**
 * The pages and templates that show a Saved section, now or in a draft or a scheduled version.
 *
 * @param {string} key - The Saved section's key.
 * @returns {Promise<{blocking: number, used: object[]}>} Those in use first; `blocking` counts those not in the bin.
 */
async function usesOf(key) {
  const replacements = { key: usedPattern(key) };
  const [mains, open] = await Promise.all([rowsOf(SQL.USED_MAIN, replacements), rowsOf(SQL.USED_VERSIONS, replacements)]);
  const byMain = new Map();
  const useOf = (row) => {
    const id = Number(row.id);
    if (!byMain.has(id)) byMain.set(id, { kind: row.kind, key: row.entry_key, name: row.name, in_bin: Boolean(wallOrNull(row.deleted_date)), live: false, draft: null, scheduled: [] });
    return byMain.get(id);
  };
  for (const row of mains) if (showsSaved(row.content, key)) useOf(row).live = true;
  for (const row of open) {
    if (!showsSaved(row.content, key)) continue;
    const use = useOf(row);
    if (row.state === "draft") use.draft = Number(row.version_no);
    else use.scheduled.push(Number(row.version_no));
  }
  const used = [...byMain.values()].map((use) => ({ ...use, scheduled: use.scheduled.sort((a, b) => a - b) }));
  used.sort((a, b) => Number(a.in_bin) - Number(b.in_bin) || String(a.name).localeCompare(String(b.name), "en-AU", { sensitivity: "base" }) || String(a.key).localeCompare(String(b.key)));
  return { blocking: used.filter((use) => !use.in_bin).length, used };
}

/**
 * What uses an entry, for an entry already read.
 *
 * @param {object} entry - From read().
 * @returns {Promise<{checked: boolean, note: (string|null), blocking: number, used: object[]}>} The answer's data.
 */
async function usedBy(entry) {
  if (entry.kind === "template") return { checked: true, note: "A template is copied into a new page, so no page changes with it.", blocking: 0, used: [] };
  if (entry.kind === "component") return { checked: false, note: "Pages can't hold a component yet: that comes with Phase 5, which adds this check.", blocking: 0, used: [] };
  return { checked: true, note: null, ...(await usesOf(entry.key)) };
}

/**
 * Adds a component, a template or a Saved section to the library, empty and unpublished.
 *
 * @param {string} kind - component, template or saved_section.
 * @param {{name: string, description: string}} input - The checked request.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {{now?: Date}} [options] - The moment, for tests.
 * @returns {Promise<object>} The entry as stored with any page warnings, or why not (400, 409).
 */
function add(kind, input, actor, { now = new Date() } = {}) {
  let draft;
  if(input.content!==undefined){
    if(kind!=="template")return Promise.resolve(fail(400,"validation","Only templates can include a layout when added."));
    const checked=checkBlocks(input.content,{...checkOptions(),mode:"draft",savedSections:true});
    if(!checked.ok)return Promise.resolve(fail(400,"validation",checked.errors[0]?.message||"Check the template layout."));
    draft=prepareContent(checked.content);
    if(!draft.ok)return Promise.resolve(fail(400,"validation",draft.message));
  }
  const key = keyOf(input.name);
  const word = emptyWordOf(key);
  if (word) return Promise.resolve(fail(400, "validation", `A name can't use the word "${word}": say what it is, for example "Price card".`, { field: "name" }));
  return withNamedLock(LOCK, BUSY, async () => {
    const existing = await read(kind, key);
    if (existing) {
      const where = existing.in_bin ? " in the bin" : "";
      return fail(409, "taken", `"${existing.name}"${where} already uses the key ${key}. ${existing.in_bin ? "Restore it, or choose another name." : "Choose another name."}`, { field: "name" });
    }
    const [named] = await rowsOf(SQL.NAME_TAKEN, { kind, name: input.name, key });
    if (named) return fail(409, "taken", `Another ${LABEL[kind][0]}${named.deleted_date ? " in the bin" : ""} is already called "${named.name}". ${named.deleted_date ? "Restore it, or choose another name." : "Choose another name."}`, { field: "name" });
    const warnings = await pageWarnings(key);
    try {
      const values={kind,key,name:input.name,description:input.description,type:CONTENT_TYPE[kind],by:Number(actor.id),now:siteNow(now),serve:0};
      if(draft){
        await sequelize.transaction(async transaction=>{
          const main=versions.insertIdOf(await sequelize.query(SQL.INSERT,{replacements:values,transaction}));
          if(!Number.isSafeInteger(main)||main<1)throw new Error("The template could not be created.");
          await sequelize.query(versions.SQL.INSERT_DRAFT,{replacements:{...values,slug:"",main,version:1,content:draft.text,bytes:draft.bytes,hash:draft.hash,note:null,from:null},transaction});
        });
      }else await run(SQL.INSERT,values);
    } catch (error) {
      if (isTaken(error)) return fail(409, "taken", `Someone else has just added an entry with the key ${key}. Choose another name.`, { field: "name" });
      throw error;
    }
    const stored = await read(kind, key);
    await record(actor, "Builder library entry added", "added", stored);
    return ok(`${LABEL[kind][1]} added. Its key is ${key}.`, "builder_library_entry", { ...stored, warnings });
  });
}

/**
 * Changes an entry's name (the same key) and description.
 *
 * @param {string} kind - component, template or saved_section.
 * @param {string} key - The entry's key, which never changes.
 * @param {{name: string, description: string}} input - The checked request.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {{now?: Date}} [options] - The moment, for tests.
 * @returns {Promise<object>} The entry as stored, or why not (400, 404, 409).
 */
function change(kind, key, input, actor, { now = new Date() } = {}) {
  if (keyOf(input.name) !== key) return Promise.resolve(fail(400, "validation", `The name must still give the key ${key}, because pages use it. To use another key, add a new ${LABEL[kind][0]}.`, { field: "name" }));
  return withNamedLock(LOCK, BUSY, async () => {
    const before = await read(kind, key);
    if (!before) return notFound(kind);
    if (before.in_bin) return fail(409, "in_bin", `This ${LABEL[kind][0]} is in the bin. Restore it before changing it.`);
    const [named] = await rowsOf(SQL.NAME_TAKEN, { kind, name: input.name, key });
    if (named) return fail(409, "taken", `Another ${LABEL[kind][0]} is already called "${named.name}". Choose another name.`, { field: "name" });
    if (affectedOf(await run(SQL.CHANGE, { entry: `${kind}:${key}`, name: input.name, description: input.description, by: Number(actor.id), now: siteNow(now) })) < 1) return notFound(kind);
    const stored = await read(kind, key);
    await record(actor, "Builder library entry changed", "changed", stored, before);
    return ok(`${LABEL[kind][1]} changed.`, "builder_library_entry", stored);
  });
}

/**
 * Where an entry is used.
 *
 * @param {string} kind - component, template or saved_section.
 * @param {string} key - The entry's key.
 * @returns {Promise<object>} The pages and templates that show it, or 404.
 */
async function whereUsed(kind, key) {
  const entry = await read(kind, key);
  if (!entry) return notFound(kind);
  const data = await usedBy(entry);
  const binned = data.used.length - data.blocking;
  let message = data.note;
  if (!message) {
    if (data.blocking) message = `Used on ${data.blocking} ${plural(data.blocking)}${binned ? `, and on ${binned} in the bin` : ""}.`;
    else message = binned ? `Not used on any page or template, only on ${binned} in the bin.` : "Not used on any page or template.";
  }
  return ok(message, "builder_library_used", data);
}

/**
 * Moves an entry to the bin; its key stays reserved. A Saved section a page or a template shows is refused (CO2).
 *
 * @param {string} kind - component, template or saved_section.
 * @param {string} key - The entry's key.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {{now?: Date}} [options] - The moment, for tests.
 * @returns {Promise<object>} The entry; one already in the bin is answered as it is (404 when missing, 409 when used).
 */
function bin(kind, key, actor, { now = new Date() } = {}) {
  return withNamedLock(LOCK, BUSY, async () => {
    const before = await read(kind, key);
    if (!before) return notFound(kind);
    const already = ok(`This ${LABEL[kind][0]} is already in the bin.`, "builder_library_entry", before);
    if (before.in_bin) return already;
    const uses = await usedBy(before);
    if (uses.blocking) {
      const names = uses.used.filter((use) => !use.in_bin).map((use) => use.name || use.key);
      const shown = names.length > MOST_NAMES ? `${names.slice(0, MOST_NAMES).join(", ")} and ${names.length - MOST_NAMES} more` : names.join(", ");
      return fail(409, "in_use", `Used on ${uses.blocking} ${plural(uses.blocking)}: ${shown}. Take it off ${uses.blocking === 1 ? "it" : "them"} first.`, uses);
    }
    const clock = siteNow(now);
    // The UPDATE only moves an entry that is not in the bin, so a second click (or two admins at once) changes nothing.
    if (affectedOf(await run(SQL.BIN, { entry: `${kind}:${key}`, by: Number(actor.id), now: clock })) < 1) return ok(already.message, already.type, await read(kind, key));
    const stored = await read(kind, key);
    await record(actor, "Builder library entry moved to the bin", "moved to the bin", stored);
    return ok(`${LABEL[kind][1]} moved to the bin. Its key stays reserved until it is restored.`, "builder_library_entry", stored);
  });
}

/**
 * Brings an entry back from the bin.
 *
 * @param {string} kind - component, template or saved_section.
 * @param {string} key - The entry's key.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {{now?: Date}} [options] - The moment, for tests.
 * @returns {Promise<object>} The entry; one not in the bin is answered as it is (404 when missing).
 */
function restore(kind, key, actor, { now = new Date() } = {}) {
  return withNamedLock(LOCK, BUSY, async () => {
    const before = await read(kind, key);
    if (!before) return notFound(kind);
    const already = ok(`This ${LABEL[kind][0]} is not in the bin.`, "builder_library_entry", before);
    if (!before.in_bin) return already;
    if (affectedOf(await run(SQL.RESTORE, { entry: `${kind}:${key}`, by: Number(actor.id), now: siteNow(now) })) < 1) return ok(already.message, already.type, await read(kind, key));
    const stored = await read(kind, key);
    await record(actor, "Builder library entry restored", "restored", stored);
    return ok(`${LABEL[kind][1]} restored.`, "builder_library_entry", stored);
  });
}

/**
 * One entry.
 *
 * @param {string} kind - component, template or saved_section.
 * @param {string} key - The entry's key.
 * @returns {Promise<object>} The entry, or 404.
 */
async function one(kind, key) {
  const found = await read(kind, key);
  return found ? ok("Fetched.", "builder_library_entry", found) : notFound(kind);
}

/**
 * The list query: fixed parts only, with every value bound.
 *
 * @param {string} kind - component, template or saved_section.
 * @param {{state?: string, search?: string}} filters - The checked filters.
 * @param {{sort: string, order: string, perPage: number, offset: number}} paging - From parseListQuery().
 * @returns {{sql: string, countSql: string, replacements: object}} The page of rows, the count and their values.
 */
function listQuery(kind, filters, { sort, order, perPage, offset }) {
  const where = ["p.kind = :kind"];
  const replacements = { kind };
  const state = filters.state || "active";
  if (state === "active") where.push("p.deleted_date IS NULL");
  else if (state === "bin") where.push("p.deleted_date IS NOT NULL");
  /* Owner, 18 Dec 2026: every word must be found (AND), each anywhere in any field searched (OR). */
  const found = wordGroups(searchWords(filters.search).map((text) => ({ text })), (w) => [`p.name LIKE ${w.like}`, `p.entry_key LIKE ${w.like}`]);
  if (found.sql) {
    where.push(found.sql);
    Object.assign(replacements, found.replacements);
  }
  const whereSql = ` WHERE ${where.join(" AND ")}`;
  const way = order === "desc" ? "DESC" : "ASC";
  const column = Object.prototype.hasOwnProperty.call(SORTS, sort) ? SORTS[sort] : SORTS.name;
  return { sql: `${SQL.LIST_SELECT}${whereSql} ORDER BY ${column} ${way}, p.id ${way} LIMIT :limit OFFSET :offset`, countSql: `${SQL.LIST_COUNT}${whereSql}`, replacements: { ...replacements, limit: perPage, offset } };
}

/**
 * One page of a kind's entries and the count of all that match.
 *
 * @param {string} kind - component, template or saved_section.
 * @param {object} filters - The checked filters.
 * @param {{page: number, perPage: number, offset: number, sort: string, order: string}} paging - From parseListQuery().
 * @returns {Promise<{rows: object[], total: number, page: number, perPage: number}>} For response.list().
 */
async function list(kind, filters, paging) {
  const built = listQuery(kind, filters, paging);
  const [found, [count]] = await Promise.all([rowsOf(built.sql, built.replacements), rowsOf(built.countSql, built.replacements)]);
  return { rows: found.map(entryOf), total: Number(count && count.total) || 0, page: paging.page, perPage: paging.perPage };
}

module.exports = { SQL, SORTS, LOCK, KINDS: LIBRARY_KINDS, keyOf, usedPattern, listQuery, list, one, add, change, whereUsed, bin, restore };
