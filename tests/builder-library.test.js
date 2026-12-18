// Page builder P2.1f (10 December 2026), design sections 7.1, 7.4 to 7.6 and scenarios CO2, CO7, CO8: the library of
// components, templates and Saved sections (dtm_page rows by kind). /api/builder/library/:kind in node-admin.
// What this file proves:
//   1. the naming rules (7.1): the key is the name in snake case; a key holding the word copy, block or section is
//      refused; a name or key another entry of the kind already has (in the bin too) is refused; a page's name in
//      the name or key is warned about, never refused;
//   2. adding: the entry is stored exactly, unpublished, with the content type of its kind, by the signed-in admin
//      on the Sydney clock, and logged; a first draft save can no longer make one on the side;
//   3. changing: the wording and the description change, the key never does (pages use it);
//   4. where a Saved section is used: on a page's or a template's live content, open draft or scheduled version,
//      found the way sniff-node finds it (an entry beside the sections), never by a mention in the text;
//   5. the bin: a Saved section a page uses is refused with the list (CO2); a template is copied, never used
//      (CO8); the key stays reserved in the bin; a second bin or restore changes nothing;
//   6. two admins at once: every change runs under one named lock, and a busy lock changes nothing;
//   7. the list, the form of every field and the routes: builder.view to read, builder.edit to add and change,
//      builder.publish to bin and restore, reached before the page builder's /:kind/:key routes.
// Nothing here reaches a database: the SQL is answered by a stand-in that keeps the rows in memory.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const log = require("../src/helpers/log.helper");
const { sequelize } = require("../src/bootstrap/database");
const library = require("../src/modules/builder/builder.library");
const versions = require("../src/modules/builder/builder.versions");
const v = require("../src/modules/builder/builder.validator");
const builderRoutes = require("../src/modules/builder/builder.routes");
const fakeDb = require("./_fake-db");

const { SQL } = library;
const NOW = new Date("2026-12-10T00:00:00Z"); // 11:00:00 in Sydney (daylight saving)
const SYDNEY_NOW = "2026-12-10 11:00:00";
const at = { now: NOW };
const ADMIN = { id: 1, user: { id: 1 } };

let rows;
let nextId;
let logged;
let lockFree;
let lockCalls;
let listCalls;
let writes;
const saved = {};

const lower = (text) => String(text).toLowerCase();
const mainEntry = (row) => (row.parent_id === null && !["old_page", "revision"].includes(row.kind) && row.entry_key ? `${row.kind}:${row.entry_key}` : null);
const draftOf = (row) => rows.find((x) => x.kind === "revision" && x.parent_id === row.id && x.state === "draft") || null;
const selected = (row) => ({ ...row, draft_version: draftOf(row) ? draftOf(row).version_no : null });
/* What a bound LIKE pattern '%"<key>"%' asks for, read back with its ! escapes undone. */
const likeText = (pattern) => pattern.replace(/^%|%$/g, "").replace(/!(.)/g, "$1");
const affected = (n) => [{ affectedRows: n }, { affectedRows: n }];
const pageContent = (...entries) => JSON.stringify({ sections: entries });
const savedRef = (key) => ({ id: `s-${key}`, type: "saved_section", v: 1, props: { key } });
const section = (blocks = []) => ({ id: "sec-1", type: "section", v: 1, props: {}, blocks });

/** The stand-in database: dtm_page and the named lock, kept in memory. */
function runSql(sql, r) {
  switch (sql) {
    case "SELECT GET_LOCK(:lockKey, :timeoutSeconds) AS got":
      lockCalls.push(r.lockKey);
      return [[{ got: lockFree ? 1 : 0 }], []];
    case "SELECT RELEASE_LOCK(:lockKey)":
      return [[{ released: 1 }], []];
    case SQL.BY_ENTRY:
      return [rows.filter((row) => mainEntry(row) === r.entry).map(selected), []];
    case SQL.NAME_TAKEN:
      return [rows.filter((row) => row.kind === r.kind && lower(row.name) === lower(r.name) && row.entry_key !== r.key).slice(0, 1).map((row) => ({ entry_key: row.entry_key, name: row.name, deleted_date: row.deleted_date })), []];
    case SQL.PAGE_NAMES:
      return [rows.filter((row) => row.kind === "page").map((row) => ({ entry_key: row.entry_key, name: row.name })), []];
    case SQL.INSERT: {
      writes.push({ sql: "INSERT", r });
      if (rows.some((row) => mainEntry(row) === `${r.kind}:${r.key}`)) {
        const error = new Error("Duplicate entry for key 'dtm_page.uq_page_main_entry'");
        error.name = "SequelizeUniqueConstraintError";
        throw error;
      }
      nextId += 1;
      rows.push({ id: nextId, kind: r.kind, entry_key: r.key, parent_id: null, name: r.name, description: r.description, state: "unpublished", version_no: 0, content_type: r.type, updated_by: r.by, updated_date: r.now, deleted_date: null, content: null });
      return [nextId, 1];
    }
    case SQL.CHANGE: {
      writes.push({ sql: "CHANGE", r });
      const row = rows.find((x) => mainEntry(x) === r.entry && x.deleted_date === null);
      if (row) Object.assign(row, { name: r.name, description: r.description, updated_by: r.by, updated_date: r.now });
      return affected(row ? 1 : 0);
    }
    case SQL.BIN: {
      writes.push({ sql: "BIN", r });
      const row = rows.find((x) => mainEntry(x) === r.entry && x.deleted_date === null);
      if (row) Object.assign(row, { deleted_date: r.now, updated_by: r.by, updated_date: r.now });
      return affected(row ? 1 : 0);
    }
    case SQL.RESTORE: {
      writes.push({ sql: "RESTORE", r });
      const row = rows.find((x) => mainEntry(x) === r.entry && x.deleted_date !== null);
      if (row) Object.assign(row, { deleted_date: null, updated_by: r.by, updated_date: r.now });
      return affected(row ? 1 : 0);
    }
    case SQL.USED_MAIN: {
      const key = likeText(r.key);
      return [rows.filter((row) => ["page", "template"].includes(row.kind) && row.content && row.content.includes("saved_section") && row.content.includes(key)).map((row) => ({ id: row.id, kind: row.kind, entry_key: row.entry_key, name: row.name, deleted_date: row.deleted_date, content: row.content })), []];
    }
    case SQL.USED_VERSIONS: {
      const key = likeText(r.key);
      const found = [];
      for (const version of rows.filter((row) => row.kind === "revision" && ["draft", "scheduled"].includes(row.state) && row.content && row.content.includes("saved_section") && row.content.includes(key))) {
        const main = rows.find((row) => row.id === version.parent_id && ["page", "template"].includes(row.kind));
        if (main) found.push({ id: main.id, kind: main.kind, entry_key: main.entry_key, name: main.name, deleted_date: main.deleted_date, state: version.state, version_no: version.version_no, content: version.content });
      }
      return [found, []];
    }
    case versions.SQL.MAIN:
      return [rows.filter((row) => mainEntry(row) === r.entry), []];
    default:
      if (/^SELECT COUNT\(\*\) AS total FROM dtm_page p /.test(sql)) {
        listCalls.push({ sql, r });
        return [[{ total: rows.filter((row) => row.kind === r.kind).length }], []];
      }
      if (/^SELECT p\.id, p\.kind, .* FROM dtm_page p LEFT JOIN dtm_page d /.test(sql)) {
        listCalls.push({ sql, r });
        return [rows.filter((row) => row.kind === r.kind).map(selected), []];
      }
      throw new Error(`unexpected SQL: ${String(sql).slice(0, 120)}`);
  }
}

const main = (id, kind, key, name, extra = {}) => ({ id, kind, entry_key: key, parent_id: null, name, description: "", state: "published", version_no: 1, content_type: kind === "component" ? "definition" : "blocks", updated_by: 2, updated_date: "2026-12-01 09:00:00", deleted_date: null, content: null, ...extra });
const version = (id, parent, number, state, content) => ({ id, kind: "revision", entry_key: null, parent_id: parent, name: "", description: "", state, version_no: number, content_type: "blocks", updated_by: 2, updated_date: "2026-12-01 09:00:00", deleted_date: null, content });

beforeEach(() => {
  rows = [
    main(10, "page", "dog-parks", "Dog parks", { content: pageContent(section(), savedRef("guest_acknowledgement")) }),
    main(11, "page", "old-offer", "Old offer", { deleted_date: "2026-12-01 09:00:00", content: pageContent(savedRef("guest_acknowledgement")) }),
    main(12, "page", "about", "About Us", { content: pageContent(section([{ id: "t", type: "text", v: 1, props: { text: "See guest_acknowledgement and saved_section" } }])) }),
    main(20, "saved_section", "guest_acknowledgement", "Guest acknowledgement"),
    main(21, "saved_section", "guest_acknowledgement_old", "Guest acknowledgement old"),
    main(22, "saved_section", "price_notes", "Price notes"),
    main(30, "template", "landing_page", "Landing page", { content: pageContent(section([savedRef("price_notes")])) }),
    main(31, "template", "legal_page", "Legal page", { content: pageContent(section()) }),
    version(32, 31, 2, "draft", pageContent(savedRef("price_notes"))),
    version(33, 12, 3, "scheduled", pageContent(savedRef("guest_acknowledgement"))),
    main(40, "component", "cards", "Cards", { content: "{}" }),
    main(41, "component", "price_card", "Price card", { deleted_date: "2026-12-02 10:00:00", content: "{}" }),
  ];
  nextId = 100;
  logged = [];
  lockFree = true;
  lockCalls = [];
  listCalls = [];
  writes = [];
  Object.assign(saved, { query: sequelize.query, transaction: sequelize.transaction, write: log.writeActivity });
  sequelize.query = async (sql, options = {}) => runSql(sql, options.replacements || {});
  sequelize.transaction = async () => ({ commit: async () => {}, rollback: async () => {} });
  log.writeActivity = async (entry) => {
    logged.push(entry);
  };
});
afterEach(() => {
  sequelize.query = saved.query;
  sequelize.transaction = saved.transaction;
  log.writeActivity = saved.write;
});

const input = (name, description = "") => ({ name, description });
const brief = (answer) => ({ code: answer.code, type: answer.type, message: answer.message });

test("P2.1f: the key is the name in snake case, the same everywhere (7.1 rule 4)", () => {
  for (const [name, key] of [
    ["Image and text rows", "image_and_text_rows"],
    ["Price card", "price_card"],
    ["Owner's card", "owners_card"],
    ["Owner’s card", "owners_card"],
    ["Step-by-step", "step_by_step"],
    ["Café menu", "cafe_menu"],
    ["Crème brûlée card", "creme_brulee_card"],
    ["Straße map", "strasse_map"],
    ["Ærø tiles", "aero_tiles"],
    ["Cards 2", "cards_2"],
    ["Price   card", "price_card"],
  ]) {
    assert.equal(library.keyOf(name), key, name);
  }
});

test("P2.1f: a name is 2 to 50 letters, numbers, spaces, ' and -, starting with a letter; a description is plain text up to 300", () => {
  const check = (body) => v.libraryEntry.validate(body);
  const problem = (body) => (check(body).error ? check(body).error.details[0].message : null);
  assert.equal(problem(input("A")), "The name needs at least 2 characters.");
  assert.equal(problem(input("Ab")), null);
  assert.equal(problem(input(`A${"b".repeat(49)}`)), null);
  assert.equal(problem(input(`A${"b".repeat(50)}`)), "The name can be up to 50 characters.");
  for (const empty of ["", "   "]) assert.equal(problem(input(empty)), "Give it a name.", JSON.stringify(empty));
  assert.equal(problem({ description: "x" }), "Give it a name.");
  for (const bad of ["1 card", "-card", "Price <b>card</b>", "Price card 🐶", "Price\tcard", "Price.card", "Price & card"]) {
    assert.equal(problem(input(bad)), "The name can only use letters, numbers, spaces, ' and -, and starts with a letter.", bad);
  }
  for (const good of ["Owner's card", "Owner’s card", "Step-by-step", "Café menu", "Cards 2", "  Price card  "]) assert.equal(problem(input(good)), null, good);
  assert.equal(check(input("  Price card  ")).value.name, "Price card");
  assert.equal(check({ name: "Price card" }).value.description, "");
  assert.equal(problem(input("Price card", "x".repeat(300))), null);
  assert.equal(problem(input("Price card", "x".repeat(301))), "The description can be up to 300 characters.");
  assert.equal(problem(input("Price card", "Shows <script>")), "The description can't contain < or >.");
  assert.equal(problem({ ...input("Price card"), key: "price" }), '"key" is not allowed');
});

test("P2.1f: only a component, a template or a Saved section is kept in the library, and a key has the builder's form", () => {
  const kindProblem = (kind) => (v.libraryParams.validate({ kind }).error || {}).message || null;
  for (const kind of ["component", "template", "saved_section"]) assert.equal(kindProblem(kind), null, kind);
  for (const kind of ["page", "shared_part", "screen_words", "revision", "old_page", "Component", ""]) assert.equal(kindProblem(kind), "Choose a component, a template or a Saved section.", kind);
  assert.equal(v.libraryEntryParams.validate({ kind: "component", key: "price_card" }).error, undefined);
  for (const key of ["Price_card", "price card", "x".repeat(101), ""]) assert.ok(v.libraryEntryParams.validate({ kind: "component", key }).error, JSON.stringify(key));
  assert.equal(v.libraryList.validate({ sort: "name", order: "asc", state: "bin", search: "card" }).error, undefined);
  assert.equal(v.libraryList.validate({ sort: "content" }).error !== undefined, true);
  assert.equal(v.libraryList.validate({ state: "hidden" }).error.message, "Show what is in the library, in the bin or both.");
});

test("P2.1f: adding stores the entry exactly, unpublished, with its kind's content type, by the admin on the Sydney clock, and logs it", async () => {
  for (const [kind, name, key, type, label] of [
    ["component", "Image and text rows", "image_and_text_rows", "definition", "Component"],
    ["template", "Questions page", "questions_page", "blocks", "Template"],
    ["saved_section", "Delivery notes", "delivery_notes", "blocks", "Saved section"],
  ]) {
    logged = [];
    writes = [];
    const answer = await library.add(kind, input(name, "Rows of a picture beside words."), ADMIN, at);
    assert.deepEqual(brief(answer), { code: 200, type: "builder_library_entry", message: `${label} added. Its key is ${key}.` }, kind);
    assert.deepEqual(writes.map((w) => w.r), [{ kind, key, name, description: "Rows of a picture beside words.", type, by: 1, now: SYDNEY_NOW, serve:0 }], kind);
    assert.deepEqual(
      { kind: answer.data.kind, key: answer.data.key, name: answer.data.name, state: answer.data.state, live_version: answer.data.live_version, draft_version: answer.data.draft_version, in_bin: answer.data.in_bin, updated_date: answer.data.updated_date, warnings: answer.data.warnings },
      { kind, key, name, state: "unpublished", live_version: 0, draft_version: null, in_bin: false, updated_date: SYDNEY_NOW, warnings: [] },
      kind,
    );
    assert.equal(logged.length, 1, kind);
    assert.equal(logged[0].logType, "Builder library entry added");
    assert.deepEqual(logged[0].newData, { kind, key, name, description: "Rows of a picture beside words.", state: "unpublished", in_bin: false });
  }
});

test("P2.1f: a key holding the word copy, block or section is refused, as a word and never as part of one (7.1 rule 5)", async () => {
  for (const [name, word] of [["Booking copy", "copy"], ["Help copies", "copies"], ["Price block", "block"], ["Blocks list", "blocks"], ["Hero section", "section"], ["Sections", "sections"]]) {
    const answer = await library.add("component", input(name), ADMIN, at);
    assert.deepEqual({ ...brief(answer), field: answer.data.field }, { code: 400, type: "validation", message: `A name can't use the word "${word}": say what it is, for example "Price card".`, field: "name" }, name);
  }
  assert.equal(writes.length, 0);
  for (const name of ["Sectional sofa", "Blockbuster banner", "Copyright note"]) assert.equal((await library.add("component", input(name), ADMIN, at)).code, 200, name);
  assert.equal(logged.length, 3);
});

test("P2.1f: a key or name another entry of the kind already has is refused, in the bin too; another kind may use it (7.1 rule 6, CO7)", async () => {
  const taken = await library.add("component", input("cards"), ADMIN, at);
  assert.deepEqual(brief(taken), { code: 409, type: "taken", message: '"Cards" already uses the key cards. Choose another name.' });
  const binned = await library.add("component", input("Price Card"), ADMIN, at);
  assert.deepEqual(brief(binned), { code: 409, type: "taken", message: '"Price card" in the bin already uses the key price_card. Restore it, or choose another name.' });
  rows.push(main(50, "component", "hero_banner", "Big banner"));
  const sameName = await library.add("component", input("Big banner"), ADMIN, at);
  assert.deepEqual(brief(sameName), { code: 409, type: "taken", message: 'Another component is already called "Big banner". Choose another name.' });
  assert.equal(writes.length, 0);
  assert.equal(logged.length, 0);
  assert.equal((await library.add("template", input("Cards"), ADMIN, at)).code, 200, "a template may share a component's name");
});

test("P2.1f: a key another admin takes between the check and the save is answered as taken, not as a failure", async () => {
  const realRun = sequelize.query;
  sequelize.query = async (sql, options = {}) => {
    if (sql === SQL.INSERT) rows.push(main(60, "component", "price_list", "Price list"));
    return realRun(sql, options);
  };
  const answer = await library.add("component", input("Price list"), ADMIN, at);
  assert.deepEqual(brief(answer), { code: 409, type: "taken", message: "Someone else has just added an entry with the key price_list. Choose another name." });
  assert.equal(logged.length, 0);
});

test("P2.1f: a page's name in the name or the key is warned about, never refused (7.1 rule 6, CO7)", async () => {
  const warned = async (name) => (await library.add("component", input(name), ADMIN, at)).data.warnings;
  assert.deepEqual(await warned("About us cards"), ['"About Us" is the name of a page. A name says what it is, never which page uses it.']);
  assert.deepEqual(await warned("Benefits list"), ['"Benefits" is the name of a page. A name says what it is, never which page uses it.']);
  assert.deepEqual(await warned("Dog parks gallery"), ['"Dog parks" is the name of a page. A name says what it is, never which page uses it.']);
  assert.deepEqual(await warned("Media gallery"), ['"News Room" is the name of a page. A name says what it is, never which page uses it.'], "a page's key (media) counts too");
  assert.deepEqual(await warned("Photo grid"), []);
  assert.deepEqual(await warned("Aboutness tiles"), [], "a whole word, never part of one");
  assert.equal(rows.filter((row) => row.kind === "component" && row.id > 100).length, 6, "every one was still added");
});

test("P2.1f: changing keeps the key: the wording and the description change, a different key is refused", async () => {
  const changed = await library.change("component", "cards", input("CARDS", "A row of cards."), ADMIN, at);
  assert.deepEqual(brief(changed), { code: 200, type: "builder_library_entry", message: "Component changed." });
  assert.deepEqual({ key: changed.data.key, name: changed.data.name, description: changed.data.description, updated_by: changed.data.updated_by, updated_date: changed.data.updated_date }, { key: "cards", name: "CARDS", description: "A row of cards.", updated_by: 1, updated_date: SYDNEY_NOW });
  assert.deepEqual({ type: logged[0].logType, old: logged[0].oldData.name, now: logged[0].newData.name }, { type: "Builder library entry changed", old: "Cards", now: "CARDS" });
  const rekeyed = await library.change("component", "cards", input("Card row"), ADMIN, at);
  assert.deepEqual({ ...brief(rekeyed), field: rekeyed.data.field }, { code: 400, type: "validation", message: "The name must still give the key cards, because pages use it. To use another key, add a new component.", field: "name" });
  assert.deepEqual(brief(await library.change("component", "nothing_here", input("Nothing here"), ADMIN, at)), { code: 404, type: "not_found", message: "That component can't be found." });
  assert.deepEqual(brief(await library.change("component", "price_card", input("Price card", "x"), ADMIN, at)), { code: 409, type: "in_bin", message: "This component is in the bin. Restore it before changing it." });
  assert.equal(writes.length, 1);
  assert.equal(logged.length, 1);
});

test("P2.1f: where a Saved section is used: live content, an open draft or a scheduled version of a page or a template", async () => {
  const answer = await library.whereUsed("saved_section", "guest_acknowledgement");
  assert.deepEqual(brief(answer), { code: 200, type: "builder_library_used", message: "Used on 2 pages or templates, and on 1 in the bin." });
  assert.deepEqual(answer.data, {
    checked: true,
    note: null,
    blocking: 2,
    used: [
      { kind: "page", key: "about", name: "About Us", in_bin: false, live: false, draft: null, scheduled: [3] },
      { kind: "page", key: "dog-parks", name: "Dog parks", in_bin: false, live: true, draft: null, scheduled: [] },
      { kind: "page", key: "old-offer", name: "Old offer", in_bin: true, live: true, draft: null, scheduled: [] },
    ],
  });
  // About Us names the key in its words and in a text block: neither shows the Saved section, as sniff-node reads it.
  const other = await library.whereUsed("saved_section", "price_notes");
  assert.deepEqual(other.data.used, [{ kind: "template", key: "legal_page", name: "Legal page", in_bin: false, live: false, draft: 2, scheduled: [] }], "inside a section it is not shown, so the landing template does not count");
  const unused = await library.whereUsed("saved_section", "guest_acknowledgement_old");
  assert.deepEqual({ ...brief(unused), used: unused.data.used, blocking: unused.data.blocking }, { code: 200, type: "builder_library_used", message: "Not used on any page or template.", used: [], blocking: 0 });
  assert.deepEqual(brief(await library.whereUsed("saved_section", "nothing_here")), { code: 404, type: "not_found", message: "That Saved section can't be found." });
});

test("P2.1f: the search for a Saved section's use is bound and literal: its key in quotes, with _ not a wildcard", () => {
  assert.equal(library.usedPattern("guest_acknowledgement"), '%"guest!_acknowledgement"%');
  assert.equal(library.usedPattern("a-b_c"), '%"a-b!_c"%');
  for (const name of ["USED_MAIN", "USED_VERSIONS"]) {
    assert.ok(SQL[name].includes("LIKE '%saved!_section%' ESCAPE '!'"), name);
    assert.ok(SQL[name].includes("LIKE :key ESCAPE '!'"), name);
  }
});

test("P2.1f: a Saved section a page uses can't go in the bin: refused with the list, nothing written (CO2)", async () => {
  const refused = await library.bin("saved_section", "guest_acknowledgement", ADMIN, at);
  assert.deepEqual(brief(refused), { code: 409, type: "in_use", message: "Used on 2 pages or templates: About Us, Dog parks. Take it off them first." });
  assert.deepEqual(refused.data.used.map((use) => use.key), ["about", "dog-parks", "old-offer"]);
  assert.equal(writes.length, 0);
  assert.equal(logged.length, 0);
  const one = await library.bin("saved_section", "price_notes", ADMIN, at);
  assert.equal(one.message, "Used on 1 page or template: Legal page. Take it off it first.");
});

test("P2.1f: the bin keeps the key reserved; binning or restoring twice changes nothing; each is logged once", async () => {
  const binned = await library.bin("saved_section", "guest_acknowledgement_old", ADMIN, at);
  assert.deepEqual(brief(binned), { code: 200, type: "builder_library_entry", message: "Saved section moved to the bin. Its key stays reserved until it is restored." });
  assert.deepEqual({ in_bin: binned.data.in_bin, deleted_date: binned.data.deleted_date }, { in_bin: true, deleted_date: SYDNEY_NOW });
  assert.deepEqual(brief(await library.bin("saved_section", "guest_acknowledgement_old", ADMIN, at)), { code: 200, type: "builder_library_entry", message: "This Saved section is already in the bin." });
  assert.equal((await library.add("saved_section", input("Guest acknowledgement old"), ADMIN, at)).code, 409, "the key stays reserved");
  const restored = await library.restore("saved_section", "guest_acknowledgement_old", ADMIN, at);
  assert.deepEqual({ ...brief(restored), in_bin: restored.data.in_bin }, { code: 200, type: "builder_library_entry", message: "Saved section restored.", in_bin: false });
  assert.deepEqual(brief(await library.restore("saved_section", "guest_acknowledgement_old", ADMIN, at)), { code: 200, type: "builder_library_entry", message: "This Saved section is not in the bin." });
  assert.deepEqual(logged.map((entry) => entry.logType), ["Builder library entry moved to the bin", "Builder library entry restored"]);
  assert.deepEqual(brief(await library.bin("template", "nothing_here", ADMIN, at)), { code: 404, type: "not_found", message: "That template can't be found." });
  assert.deepEqual(brief(await library.restore("component", "nothing_here", ADMIN, at)), { code: 404, type: "not_found", message: "That component can't be found." });
});

test("P2.1f: a template is copied into a page, never shown by one, so it may go in the bin; a component is not checked until Phase 5", async () => {
  const template = await library.whereUsed("template", "landing_page");
  assert.deepEqual(template.data, { checked: true, note: "A template is copied into a new page, so no page changes with it.", blocking: 0, used: [] });
  assert.equal((await library.bin("template", "landing_page", ADMIN, at)).code, 200);
  const component = await library.whereUsed("component", "cards");
  assert.deepEqual(component.data, { checked: false, note: "Pages can't hold a component yet: that comes with Phase 5, which adds this check.", blocking: 0, used: [] });
  assert.equal((await library.bin("component", "cards", ADMIN, at)).code, 200);
});

test("P2.1f: two changes at once wait for each other; when the lock is busy nothing is read or written", async () => {
  await library.add("component", input("Photo grid"), ADMIN, at);
  assert.deepEqual(lockCalls, [library.LOCK]);
  lockFree = false;
  writes = [];
  for (const attempt of [() => library.add("component", input("Photo row"), ADMIN, at), () => library.change("component", "cards", input("Cards"), ADMIN, at), () => library.bin("component", "cards", ADMIN, at), () => library.restore("component", "price_card", ADMIN, at)]) {
    assert.deepEqual(brief(await attempt()), { code: 409, type: "busy", message: "Someone else is changing the library right now. Please try again in a moment." });
  }
  assert.equal(writes.length, 0);
  assert.equal(logged.length, 1);
});

test("P2.1f: a first draft save no longer makes a component, a template or a Saved section on the side", async () => {
  for (const kind of ["component", "template", "saved_section"]) {
    const entry = { kind, key: "made_on_the_side", name: "Made on the side", slug: "", contentType: kind === "component" ? "definition" : "blocks" };
    const answer = await versions.saveDraft(entry, { draft_token: "none", content: { blocks: [] }, note: "" }, ADMIN, at);
    assert.deepEqual({ code: answer.code, type: answer.type, message: answer.message }, { code: 404, type: "not_found", message: "Add it to the library first: that is where it gets its name and key." }, kind);
  }
  assert.equal(rows.some((row) => row.entry_key === "made_on_the_side"), false);
});

test("P2.1f: the list is the kind asked for, in the library by default, by name A to Z, ending on the id", () => {
  const built = library.listQuery("component", {}, { sort: "name", order: "asc", perPage: 20, offset: 0 });
  assert.equal(built.sql, `${SQL.LIST_SELECT} WHERE p.kind = :kind AND p.deleted_date IS NULL ORDER BY p.name ASC, p.id ASC LIMIT :limit OFFSET :offset`);
  assert.equal(built.countSql, `${SQL.LIST_COUNT} WHERE p.kind = :kind AND p.deleted_date IS NULL`);
  assert.deepEqual(built.replacements, { kind: "component", limit: 20, offset: 0 });
  assert.match(library.listQuery("template", { state: "bin" }, { sort: "name", order: "asc", perPage: 20, offset: 0 }).sql, /WHERE p\.kind = :kind AND p\.deleted_date IS NOT NULL ORDER/);
  assert.match(library.listQuery("template", { state: "all" }, { sort: "name", order: "asc", perPage: 20, offset: 0 }).sql, /WHERE p\.kind = :kind ORDER/);
  for (const [sort, column] of Object.entries(library.SORTS)) {
    for (const order of ["asc", "desc"]) {
      const way = order.toUpperCase();
      assert.ok(library.listQuery("component", {}, { sort, order, perPage: 20, offset: 0 }).sql.endsWith(` ORDER BY ${column} ${way}, p.id ${way} LIMIT :limit OFFSET :offset`), `${sort} ${order}`);
    }
  }
  assert.deepEqual(Object.keys(library.SORTS), ["name", "key", "state", "live_version", "updated_date"]);
  assert.ok(library.listQuery("component", {}, { sort: "content; DROP", order: "asc", perPage: 20, offset: 0 }).sql.includes("ORDER BY p.name ASC"), "an unknown sort falls back to the name");
});

test("P2.1f: a list search is bound and literal: % and _ are not wildcards", () => {
  const built = library.listQuery("saved_section", { search: "50%_off" }, { sort: "name", order: "asc", perPage: 20, offset: 0 });
  /* Owner, 18 Dec 2026: each word is its own group (here one word), every group required. */
  assert.match(built.sql, /AND \(\(p\.name LIKE :like0 OR p\.entry_key LIKE :like0\)\) ORDER/);
  assert.equal(built.replacements.like0, "%50\\%\\_off%");
  assert.doesNotMatch(built.sql, /50%/);
});

test("P2.1f: the list answers its rows and the whole count, each row as the library shows it", async () => {
  rows.push(version(70, 40, 2, "draft", "{}"));
  const answer = await library.list("component", {}, { page: 1, perPage: 20, offset: 0, sort: "name", order: "asc" });
  assert.deepEqual({ total: answer.total, page: answer.page, perPage: answer.perPage }, { total: 2, page: 1, perPage: 20 });
  assert.deepEqual(answer.rows.find((row) => row.key === "cards"), { id: 40, kind: "component", key: "cards", name: "Cards", description: "", state: "published", live_version: 1, draft_version: 2, updated_by: 2, updated_date: "2026-12-01 09:00:00", in_bin: false, deleted_date: null });
  assert.equal(listCalls.length, 2);
});

test("P2.1f: the fixed reads and writes go through a key, and only where-used reads a page's content", () => {
  assert.match(SQL.BY_ENTRY, /WHERE p\.main_entry = :entry$/);
  assert.match(SQL.NAME_TAKEN, /WHERE kind = :kind AND name = :name AND entry_key <> :key LIMIT 1$/);
  assert.equal(SQL.PAGE_NAMES, "SELECT entry_key, name FROM dtm_page WHERE kind = 'page'");
  for (const name of ["CHANGE", "BIN"]) assert.match(SQL[name], /WHERE main_entry = :entry AND deleted_date IS NULL$/, name);
  assert.match(SQL.RESTORE, /WHERE main_entry = :entry AND deleted_date IS NOT NULL$/);
  // The old site's columns get the very defaults the version engine gives them; only the description is the admin's.
  assert.equal(SQL.INSERT, versions.SQL.INSERT_MAIN.replace(":slug", "''").replace(/VALUES \((:kind, :key, NULL, '', :name, )''/, "VALUES ($1:description"));
  for (const [name, sql] of Object.entries(SQL)) {
    if (!name.startsWith("USED_")) assert.doesNotMatch(sql, /\bcontent\b(?!_type|_bytes)/, `${name} never reads a page's content`);
  }
  // Content is read only to be checked, so only rows that can show a Saved section are read: page and template main
  // rows, and open drafts and scheduled versions (idx_page_schedule), never the published history, which only grows.
  assert.match(SQL.USED_MAIN, /^SELECT id, kind, entry_key, name, deleted_date, content FROM dtm_page FORCE INDEX \(idx_page_kind\) WHERE kind IN \('page', 'template', 'shared_part'\) AND /);
  assert.match(SQL.USED_VERSIONS, / FROM dtm_page v FORCE INDEX \(idx_page_schedule\) JOIN dtm_page m /);
  assert.match(SQL.USED_VERSIONS, /JOIN dtm_page m ON m\.id = v\.parent_id AND m\.kind IN \('page', 'template', 'shared_part'\) WHERE v\.kind = 'revision' AND v\.state IN \('draft', 'scheduled'\) AND /);
});

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 9, name: "Bookings only", access_level: "admin", access_type: "selected" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "Admin", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const signedIn = async (id) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  const auth = (r) => r.set("Authorization", `Bearer ${token}`);
  return { get: (url) => auth(request(app).get(url)), post: (url) => auth(request(app).post(url)), put: (url) => auth(request(app).put(url)) };
};
const withAdmins = async (work) => {
  const db = fakeDb.install({ Roll: ROLES, ModuleAction: [], RollAction: [], User: [person(1, 1), person(5, 9)] });
  const checkPassword = laravel.checkEmailPassword;
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
  try {
    await work();
  } finally {
    db.restore();
    laravel.checkEmailPassword = checkPassword;
  }
};
const ROUTES = [
  ["get", "/library/:kind", "builder.view"],
  ["post", "/library/:kind", "builder.edit"],
  ["get", "/library/:kind/:key", "builder.view"],
  ["put", "/library/:kind/:key", "builder.edit"],
  ["get", "/library/:kind/:key/used", "builder.view"],
  ["post", "/library/:kind/:key/bin", "builder.publish"],
  ["post", "/library/:kind/:key/restore", "builder.publish"],
];

test("P2.1f: reading needs builder.view, adding and changing builder.edit, and the bin builder.publish (it changes the Add panel for everyone)", () => {
  for (const [method, path, needed] of ROUTES) {
    const layer = builderRoutes.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
    assert.ok(layer, `${method} ${path}`);
    for (const held of ["builder.view", "builder.edit", "builder.publish"]) {
      let passed = false;
      const res = { status: () => res, json: () => res };
      layer.route.stack[0].handle({ admin: { permissions: [held] } }, res, () => {
        passed = true;
      });
      assert.equal(passed, held === needed, `${method} ${path} with only ${held}`);
    }
  }
  const index = (path) => builderRoutes.stack.findIndex((l) => l.route && l.route.path === path);
  for (const [, path] of ROUTES) assert.ok(index(path) < index("/:kind/:key"), `${path} comes before the page builder's /:kind/:key routes`);
});

test("P2.1f: signed out is 401 and a role without the page builder 403, on every library route", async () => {
  await withAdmins(async () => {
    const other = await signedIn(5);
    for (const [method, path] of ROUTES) {
      const url = `/api/builder${path.replace(":kind", "component").replace(":key", "cards")}`;
      assert.equal((await request(app)[method](url)).status, 401, `${method} ${url}`);
      const refused = await other[method](url);
      assert.deepEqual({ status: refused.status, type: refused.body.type }, { status: 403, type: "permission" }, `${method} ${url}`);
    }
  });
  assert.equal(writes.length, 0);
});

test("P2.1f: an administrator adds, lists, reads, changes, checks, bins and restores through the routes", async () => {
  await withAdmins(async () => {
    const admin = await signedIn(1);
    const made = await admin.post("/api/builder/library/component").send({ name: "Photo grid", description: "Pictures in rows." });
    assert.deepEqual({ status: made.status, success: made.body.success, type: made.body.type, key: made.body.data.key }, { status: 200, success: "1", type: "builder_library_entry", key: "photo_grid" });
    const refused = await admin.post("/api/builder/library/component").send({ name: "<b>" });
    assert.deepEqual({ status: refused.status, success: refused.body.success, type: refused.body.type, field: refused.body.data.field }, { status: 400, success: "0", type: "validation", field: "name" });
    assert.equal((await admin.post("/api/builder/library/page").send({ name: "Photo grid" })).status, 400, "a page is not made in the library");
    const listed = await admin.get("/api/builder/library/component?sort=name&order=desc&per_page=10");
    assert.deepEqual({ status: listed.status, type: listed.body.type, rows: listed.body.data.rows.length }, { status: 200, type: "builder_library", rows: 3 });
    assert.ok(listed.body.data.pagination, "the paging facts every list has");
    assert.match(listCalls[0].sql, / ORDER BY p\.name DESC, p\.id DESC LIMIT :limit OFFSET :offset$/);
    assert.equal((await admin.get("/api/builder/library/component/photo_grid")).body.data.name, "Photo grid");
    assert.equal((await admin.get("/api/builder/library/component/Photo_Grid")).status, 400);
    const changed = await admin.put("/api/builder/library/component/photo_grid").send({ name: "Photo Grid", description: "" });
    assert.deepEqual({ status: changed.status, name: changed.body.data.name }, { status: 200, name: "Photo Grid" });
    assert.equal((await admin.get("/api/builder/library/saved_section/guest_acknowledgement/used")).body.data.blocking, 2);
    assert.equal((await admin.post("/api/builder/library/saved_section/guest_acknowledgement/bin")).status, 409);
    assert.equal((await admin.post("/api/builder/library/component/photo_grid/bin")).body.data.in_bin, true);
    assert.equal((await admin.post("/api/builder/library/component/photo_grid/restore")).body.data.in_bin, false);
    assert.equal((await admin.post("/api/builder/library/component/photo_grid/restore").send({ extra: 1 })).status, 400);
    // Signing in writes its own "Login success" line; only the library lines are counted here.
    assert.deepEqual(logged.map((entry) => entry.logType).filter((type) => type.startsWith("Builder library")), ["Builder library entry added", "Builder library entry changed", "Builder library entry moved to the bin", "Builder library entry restored"]);
  });
});
