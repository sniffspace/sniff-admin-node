// Page builder P2.1c (owner's go, 9 December 2026), design 12.4, 12.5 and P6.2: one version whole, and two
// versions compared - GET /api/builder/:kind/:key/versions/:version and GET /api/builder/:kind/:key/compare.
// What this file proves:
//   1. the comparison (builder.compare.js): blocks are matched by their id wherever they sit, so a block put in
//      or taken out never makes the blocks after it look moved; a block is moved when it changes parent, or
//      leaves the order the blocks around it keep (the fewest moves); a changed block names each field that
//      changed; a screen's words and a component's definition are compared field by field; no name is ever
//      read from an object's prototype; the list is capped and says so, while the counts stay whole;
//   2. the engine (builder.versions.js): any version of the entry, in any state, through its own key; a
//      missing version answers 404 and names which one; content that no longer matches its fingerprint 409;
//   3. the routes: signed out 401, a role without the page builder 403, both ask for builder.view only; the
//      version numbers are checked before the engine is called.
// Nothing here reaches a database: the engine's SQL is answered by a stand-in.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const { sequelize } = require("../src/bootstrap/database");
const versions = require("../src/modules/builder/builder.versions");
// The engine as it is: the route tests below stand in for it before each test.
const real = { readVersion: versions.readVersion, compare: versions.compare };
const compare = require("../src/modules/builder/builder.compare");
const { prepareContent } = require("../src/modules/builder/builder.content");
const builderRoutes = require("../src/modules/builder/builder.routes");
const fakeDb = require("./_fake-db");

const block = (id, text, extra = {}) => ({ id, type: "text", v: 1, props: { text }, ...extra });
const group = (id, blocks) => ({ id, type: "group", v: 1, props: {}, blocks });
const section = (id, blocks) => ({ id, type: "section", v: 1, props: {}, blocks });
const pageOf = (...sections) => ({ sections });
const four = () => [block("b1", "One"), block("b2", "Two"), block("b3", "Three"), block("b4", "Four")];
const pick = (list, ...ids) => ids.map((id) => list.find((item) => item.id === id));
const tagged = (result, what) => result.changes.filter((change) => change.what.includes(what)).map((change) => change.id);

// ---------------------------------------------------------------- 1. the comparison

test("P2.1c: the same page twice has no changes, and every block counts as unchanged", () => {
  const page = pageOf(section("s1", four()));
  const result = compare.compareContent("blocks", page, structuredClone(page));
  assert.deepEqual(result, { mode: "blocks", summary: { added: 0, removed: 0, changed: 0, moved: 0, unchanged: 5 }, changes: [], more: false });
});

test("P2.1c: a block put in the middle is added, and the blocks after it are not moved", () => {
  const list = four();
  const result = compare.compareContent("blocks", pageOf(section("s1", list)), pageOf(section("s1", [list[0], block("bx", "New"), ...list.slice(1)])));
  assert.deepEqual(result.changes, [{ id: "bx", type: "text", what: ["added"], path_from: null, path_to: "sections[0].blocks[1]", fields: [], fields_more: false }]);
  assert.deepEqual(result.summary, { added: 1, removed: 0, changed: 0, moved: 0, unchanged: 5 });
});

test("P2.1c: a block taken out is removed, with where it was; the blocks after it are not moved", () => {
  const list = four();
  const result = compare.compareContent("blocks", pageOf(section("s1", list)), pageOf(section("s1", pick(list, "b1", "b3", "b4"))));
  assert.deepEqual(result.changes, [{ id: "b2", type: "text", what: ["removed"], path_from: "sections[0].blocks[1]", path_to: null, fields: [], fields_more: false }]);
  assert.deepEqual(result.summary, { added: 0, removed: 1, changed: 0, moved: 0, unchanged: 4 });
});

test("P2.1c: a changed block names every field that changed, sorted, down to an item in a list", () => {
  const from = pageOf(section("s1", [block("b1", "One", { style: { color: "brand" } }), { id: "b2", type: "links", v: 1, props: { items: [{ href: "/a" }, { href: "/b" }] } }]));
  const to = pageOf(section("s1", [block("b1", "Uno", { v: 2, style: { color: "brand", size: "lg" }, advanced: { hide_on: ["phone"] } }), { id: "b2", type: "links", v: 1, props: { items: [{ href: "/a" }, { href: "/c" }, { href: "/d" }] } }]));
  const result = compare.compareContent("blocks", from, to);
  assert.deepEqual(result.changes, [
    { id: "b1", type: "text", what: ["changed"], path_from: "sections[0].blocks[0]", path_to: "sections[0].blocks[0]", fields: [{ path: "advanced", what: "added" }, { path: "props.text", what: "changed" }, { path: "style.size", what: "added" }, { path: "v", what: "changed" }], fields_more: false },
    { id: "b2", type: "links", what: ["changed"], path_from: "sections[0].blocks[1]", path_to: "sections[0].blocks[1]", fields: [{ path: "props.items[1].href", what: "changed" }, { path: "props.items[2]", what: "added" }], fields_more: false },
  ]);
  // A value that turns from words into a group of fields is one change, not a list of new ones.
  const shape = compare.compareContent("blocks", pageOf(section("s1", [block("b1", "One")])), pageOf(section("s1", [block("b1", { en: "One" })])));
  assert.deepEqual(shape.changes[0].fields, [{ path: "props.text", what: "changed" }]);
});

test("P2.1c: a block taken out of the order is the only one moved (the fewest moves)", () => {
  const list = four();
  const run = (...ids) => compare.compareContent("blocks", pageOf(section("s1", list)), pageOf(section("s1", pick(list, ...ids))));
  assert.deepEqual(tagged(run("b4", "b1", "b2", "b3"), "moved"), ["b4"]);
  assert.deepEqual(tagged(run("b2", "b3", "b4", "b1"), "moved"), ["b1"]);
  const swapped = run("b1", "b3", "b2", "b4");
  assert.equal(tagged(swapped, "moved").length, 1);
  assert.ok(["b2", "b3"].includes(tagged(swapped, "moved")[0]));
  assert.deepEqual(run("b4", "b3", "b2", "b1").summary.moved, 3, "reversed: three moves put four blocks back in order");
  const moved = run("b4", "b1", "b2", "b3").changes[0];
  assert.deepEqual({ path_from: moved.path_from, path_to: moved.path_to, what: moved.what }, { path_from: "sections[0].blocks[3]", path_to: "sections[0].blocks[0]", what: ["moved"] });
});

test("P2.1c: a block that changes parent is moved; the blocks inside it are not", () => {
  const box = group("g1", [block("c1", "Inside")]);
  const from = pageOf(section("s1", [block("b1", "One"), box]), section("s2", [block("b3", "Three")]));
  const to = pageOf(section("s1", [block("b1", "One")]), section("s2", [block("b3", "Three"), structuredClone(box)]));
  const result = compare.compareContent("blocks", from, to);
  assert.deepEqual(result.changes, [{ id: "g1", type: "group", what: ["moved"], path_from: "sections[0].blocks[1]", path_to: "sections[1].blocks[1]", fields: [], fields_more: false }]);
});

test("P2.1c: a section moved is one move; its blocks keep their place inside it", () => {
  const s = [section("s1", [block("b1", "One")]), section("s2", [block("b2", "Two")]), section("s3", [block("b3", "Three")])];
  const result = compare.compareContent("blocks", pageOf(...s), pageOf(s[2], s[0], s[1]));
  assert.deepEqual(tagged(result, "moved"), ["s3"]);
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0].type, "section");
});

test("P2.1c: a block both changed and moved says both; a new group and what is inside it are both added, in page order", () => {
  const list = four();
  const to = pick(list, "b1", "b2", "b3").map((item) => structuredClone(item));
  to.unshift(block("b4", "Four, changed"));
  to.push(group("g9", [block("c9", "New inside")]));
  const result = compare.compareContent("blocks", pageOf(section("s1", list)), pageOf(section("s1", to)));
  assert.deepEqual(result.changes.map((change) => [change.id, change.what]), [["b4", ["changed", "moved"]], ["g9", ["added"]], ["c9", ["added"]]]);
  assert.deepEqual(result.changes[0].fields, [{ path: "props.text", what: "changed" }]);
  assert.equal(result.changes[2].path_to, "sections[0].blocks[4].blocks[0]");
});

test("P2.1c: blocks with no id, or an id used twice, are matched by their place and never stop the comparison", () => {
  const plain = (text) => ({ sections: [{ type: "section", blocks: [{ type: "text", props: { text } }] }] });
  const result = compare.compareContent("blocks", plain("a"), plain("b"));
  assert.deepEqual(result.changes, [{ id: null, type: "text", what: ["changed"], path_from: "sections[0].blocks[0]", path_to: "sections[0].blocks[0]", fields: [{ path: "props.text", what: "changed" }], fields_more: false }]);
  const twice = pageOf(section("s1", [block("x", "First"), block("x", "Second")]));
  const again = compare.compareContent("blocks", twice, structuredClone(twice));
  assert.equal(again.changes.length, 0);
  assert.equal(again.summary.unchanged, 3);
  // Not a page at all: nothing to match, everything on the other side is new.
  assert.equal(compare.compareContent("blocks", {}, pageOf(section("s1", []))).summary.added, 1);
  assert.equal(compare.compareContent("blocks", pageOf(section("s1", ["text", null])), pageOf(section("s1", []))).summary.removed, 2);
});

test("P2.1c: a screen's words and a component's definition are compared field by field, with odd names quoted", () => {
  const from = { managed_content: { text: { hero: { enabled: true, value: "Find a park" }, old: { enabled: true, value: "x" } } } };
  const to = { managed_content: { text: { hero: { enabled: true, value: "Find a dog park" }, new_word: { enabled: false, value: "y" }, "odd name": "z" } } };
  const result = compare.compareContent("fields", from, to);
  assert.deepEqual(result, {
    mode: "fields",
    summary: { added: 2, removed: 1, changed: 1 },
    changes: [
      { path: "managed_content.text.hero.value", what: "changed" },
      { path: "managed_content.text.new_word", what: "added" },
      { path: 'managed_content.text["odd name"]', what: "added" },
      { path: "managed_content.text.old", what: "removed" },
    ],
    more: false,
  });
  assert.deepEqual(compare.compareContent("fields", { a: [1, 2] }, { a: [1, 3, 4] }).changes, [{ path: "a[1]", what: "changed" }, { path: "a[2]", what: "added" }]);
});

test("P2.1c: a name like __proto__ is read only from the object itself, never from its prototype", () => {
  const withProto = JSON.parse('{"__proto__":{"x":1},"a":1}');
  assert.deepEqual(compare.compareContent("fields", withProto, { a: 1 }).changes, [{ path: "__proto__", what: "removed" }]);
  assert.deepEqual(compare.compareContent("fields", { a: 1 }, withProto).changes, [{ path: "__proto__", what: "added" }]);
  const constructor = JSON.parse('{"constructor":{"name":"Object"}}');
  assert.deepEqual(compare.compareContent("fields", {}, constructor).changes, [{ path: "constructor", what: "added" }]);
  // The same inside a block: its own field of that name is compared like any other, never lost.
  const odd = JSON.parse('{"sections":[{"id":"s1","type":"section","blocks":[{"id":"b1","type":"text","__proto__":{"x":1}}]}]}');
  const plain = JSON.parse('{"sections":[{"id":"s1","type":"section","blocks":[{"id":"b1","type":"text"}]}]}');
  assert.deepEqual(compare.compareContent("blocks", odd, plain).changes.map((change) => [change.id, change.fields]), [["b1", [{ path: "__proto__", what: "removed" }]]]);
  assert.equal({}.x, undefined, "nothing reached Object.prototype");
});

test("P2.1c: the list stops at 1,000 changes and 50 fields a block, says so, and the counts stay whole", () => {
  const many = Array.from({ length: 1500 }, (_, i) => block(`n${i}`, `New ${i}`));
  const result = compare.compareContent("blocks", pageOf(section("s1", [])), pageOf(section("s1", many)));
  assert.equal(result.changes.length, compare.MAX_CHANGES);
  assert.equal(compare.MAX_CHANGES, 1000);
  assert.equal(result.more, true);
  assert.equal(result.summary.added, 1500);
  const wide = (word) => ({ id: "w", type: "text", v: 1, props: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`f${String(i).padStart(2, "0")}`, word])) });
  const fields = compare.compareContent("blocks", pageOf(section("s1", [wide("a")])), pageOf(section("s1", [wide("b")]))).changes[0];
  assert.equal(fields.fields.length, compare.MAX_FIELDS);
  assert.equal(compare.MAX_FIELDS, 50);
  assert.equal(fields.fields_more, true);
  const words = Object.fromEntries(Array.from({ length: 1200 }, (_, i) => [`w${i}`, "x"]));
  const capped = compare.compareContent("fields", {}, words);
  assert.deepEqual({ listed: capped.changes.length, more: capped.more, added: capped.summary.added }, { listed: 1000, more: true, added: 1200 });
});

test("P2.1c: values nested deeper than 64 levels (a definition may hold 256) are compared whole at that depth", () => {
  const deep = (levels, leaf) => (levels === 0 ? leaf : { n: deep(levels - 1, leaf) });
  assert.deepEqual(compare.compareContent("fields", deep(100, 1), deep(100, 1)).changes, []);
  assert.deepEqual(compare.compareContent("fields", deep(100, 1), deep(100, 2)).changes, [{ path: Array(64).fill("n").join("."), what: "changed" }]);
});

// ---------------------------------------------------------------- 2. the engine

const ENTRY = { kind: "page", key: "parks", name: "parks", slug: "", contentType: "blocks" };
const WORDS = { kind: "screen_words", key: "sign_in", name: "sign_in", slug: "", contentType: "words" };
const asDate = (wall) => (wall ? new Date(`${wall.replace(" ", "T")}Z`) : null);
const P1 = pageOf(section("s1", [block("b1", "One"), block("b2", "Two"), block("b3", "Three")]));
const P3 = pageOf(section("s1", [block("b2", "Two"), block("b3", "Three"), block("b1", "One, changed"), block("b9", "New")]));
const stored = (parent, version, state, content, extra = {}) => {
  const prepared = prepareContent(content);
  return { id: parent * 100 + version, kind: "revision", parent_id: parent, version_no: version, state, note: `v${version}`, content: prepared.text, content_bytes: prepared.bytes, content_hash: prepared.hash, publish_at: null, published_by: state === "published" ? 1 : null, published_date: state === "published" ? asDate(`2026-12-0${version} 10:00:00`) : null, updated_by: 1, updated_date: asDate("2026-12-09 10:00:00"), ...extra };
};
let rows;
let seen;

const realQuery = sequelize.query;
const engine = () => {
  rows = [
    { id: 10, kind: "page", entry_key: "parks", parent_id: null, state: "published", version_no: 2, content_type: "blocks", published_date: asDate("2026-12-02 10:00:00"), editing_by: null, editing_since: null },
    stored(10, 1, "published", P1),
    stored(10, 2, "published", P1),
    stored(10, 3, "draft", P3),
    stored(10, 4, "discarded", P1),
    { id: 20, kind: "page", entry_key: "other", parent_id: null, state: "published", version_no: 5, content_type: "blocks", published_date: null, editing_by: null, editing_since: null },
    stored(20, 5, "published", P3),
    { id: 30, kind: "screen_words", entry_key: "sign_in", parent_id: null, state: "published", version_no: 1, content_type: "words", published_date: null, editing_by: null, editing_since: null },
    stored(30, 1, "published", { managed_content: { text: { title: { enabled: true, value: "Sign in" } } } }),
    stored(30, 2, "draft", { managed_content: { text: { title: { enabled: true, value: "Log in" } } } }),
  ];
  seen = [];
  sequelize.query = async (sql, { replacements: r }) => {
    seen.push(sql);
    if (sql === versions.SQL.MAIN) return [rows.filter((row) => row.parent_id === null && `${row.kind}:${row.entry_key}` === r.entry), []];
    if (sql === versions.SQL.ONE_VERSION) return [rows.filter((row) => row.parent_id === r.main && row.version_no === r.version && row.kind === "revision"), []];
    throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
  };
};

test("P2.1c: one version is read whole in any state, through the entry's own version key", async () => {
  engine();
  try {
    const draft = await real.readVersion(ENTRY, 3);
    assert.deepEqual({ code: draft.code, status: draft.status, type: draft.type }, { code: 200, status: "1", type: "builder_version" });
    const p3 = prepareContent(P3);
    assert.deepEqual(draft.data, { version: 3, state: "draft", is_live: false, note: "v3", bytes: p3.bytes, hash: p3.hash, publish_at: null, published_by: null, published_date: null, updated_by: 1, updated_date: "2026-12-09 10:00:00", content: P3 });
    const live = await real.readVersion(ENTRY, 2);
    assert.deepEqual({ state: live.data.state, is_live: live.data.is_live, published_by: live.data.published_by, published_date: live.data.published_date }, { state: "published", is_live: true, published_by: 1, published_date: "2026-12-02 10:00:00" });
    assert.equal((await real.readVersion(ENTRY, 4)).data.state, "discarded");
    assert.equal((await real.readVersion(ENTRY, 1)).data.is_live, false, "published before, not live now");
    // Only the main row and the one version are read; the version through (parent_id, version_no).
    assert.deepEqual([...new Set(seen)], [versions.SQL.MAIN, versions.SQL.ONE_VERSION]);
    assert.match(versions.SQL.ONE_VERSION, /WHERE parent_id = :main AND version_no = :version AND kind = 'revision'$/);
    assert.doesNotMatch(versions.SQL.ONE_VERSION, /state\s*=/, "any state: a draft, a scheduled, a published or a discarded version");
  } finally {
    sequelize.query = realQuery;
  }
});

test("P2.1c: a version that is not this entry's is 404; content that no longer matches its fingerprint is 409", async () => {
  engine();
  try {
    for (const [entry, number] of [[ENTRY, 5], [ENTRY, 99], [{ ...ENTRY, key: "nowhere" }, 1]]) {
      const missing = await real.readVersion(entry, number);
      assert.deepEqual({ code: missing.code, type: missing.type, message: missing.message, data: missing.data }, { code: 404, type: "not_found", message: "That version can't be found.", data: { field: "version" } }, `${entry.key} ${number}`);
    }
    rows.find((row) => row.id === 1001).content = rows.find((row) => row.id === 1001).content.replace("One", "Ten");
    const damaged = await real.readVersion(ENTRY, 1);
    assert.deepEqual({ code: damaged.code, type: damaged.type }, { code: 409, type: "damaged" });
    assert.equal(JSON.stringify(damaged).includes("Ten"), false, "damaged content is never sent");
    const refused = await real.readVersion({ ...ENTRY, kind: "revision" }, 1);
    assert.deepEqual({ code: refused.code, type: refused.type }, { code: 400, type: "validation" });
  } finally {
    sequelize.query = realQuery;
  }
});

test("P2.1c: two versions are compared as blocks, or field by field for a screen's words; equal content is the same", async () => {
  engine();
  try {
    const result = await real.compare(ENTRY, 1, 3);
    assert.deepEqual({ code: result.code, status: result.status, type: result.type }, { code: 200, status: "1", type: "builder_compare" });
    const [p1, p3] = [prepareContent(P1), prepareContent(P3)];
    assert.deepEqual(result.data.from, { version: 1, state: "published", bytes: p1.bytes, hash: p1.hash });
    assert.deepEqual(result.data.to, { version: 3, state: "draft", bytes: p3.bytes, hash: p3.hash });
    assert.equal(result.data.same, false);
    assert.equal(result.data.mode, "blocks");
    assert.deepEqual(result.data.summary, { added: 1, removed: 0, changed: 1, moved: 1, unchanged: 3 });
    assert.deepEqual(result.data.changes.map((change) => [change.id, change.what]), [["b1", ["changed", "moved"]], ["b9", ["added"]]]);
    const same = await real.compare(ENTRY, 4, 1);
    assert.deepEqual({ same: same.data.same, changes: same.data.changes, from: same.data.from.state }, { same: true, changes: [], from: "discarded" });
    const words = await real.compare(WORDS, 1, 2);
    assert.deepEqual({ mode: words.data.mode, changes: words.data.changes }, { mode: "fields", changes: [{ path: "managed_content.text.title.value", what: "changed" }] });
  } finally {
    sequelize.query = realQuery;
  }
});

test("P2.1c: comparing names the version that is missing, refuses damaged content, and never mixes entries", async () => {
  engine();
  try {
    for (const [from, to, field] of [[1, 99, "to"], [99, 1, "from"], [1, 5, "to"]]) {
      const missing = await real.compare(ENTRY, from, to);
      assert.deepEqual({ code: missing.code, type: missing.type, data: missing.data }, { code: 404, type: "not_found", data: { field } }, `${from} ${to}`);
    }
    assert.equal((await real.compare({ ...ENTRY, key: "nowhere" }, 1, 2)).code, 404);
    rows.find((row) => row.id === 1003).content_hash = "0".repeat(64);
    const damaged = await real.compare(ENTRY, 1, 3);
    assert.deepEqual({ code: damaged.code, type: damaged.type }, { code: 409, type: "damaged" });
  } finally {
    sequelize.query = realQuery;
  }
});

// ---------------------------------------------------------------- 3. the routes

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 9, name: "Bookings only", access_level: "admin", access_type: "selected" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "Admin", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const URL = "/api/builder/page/parks";
let db;
let calls;
const saved = {};

beforeEach(() => {
  calls = [];
  Object.assign(saved, { readVersion: versions.readVersion, compare: versions.compare, query: sequelize.query, check: laravel.checkEmailPassword });
  for (const name of ["readVersion", "compare"]) {
    versions[name] = async (...args) => {
      calls.push({ name, args });
      return { status: "1", code: 200, type: "builder_ok", message: "Fetched.", data: {} };
    };
  }
  db = fakeDb.install({ Roll: ROLES, ModuleAction: [], RollAction: [], User: [person(1, 1), person(5, 9)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  versions.readVersion = saved.readVersion;
  versions.compare = saved.compare;
  sequelize.query = saved.query;
  laravel.checkEmailPassword = saved.check;
});

const as = async (id) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  return { get: (url) => request(app).get(url).set("Authorization", `Bearer ${token}`) };
};

test("P2.1c: signed out is 401 and a role without the page builder 403; reading a version or comparing asks for builder.view only", async () => {
  const other = await as(5);
  for (const url of [`${URL}/versions/3`, `${URL}/compare?from=1&to=3`]) {
    assert.equal((await request(app).get(url)).status, 401, url);
    const refused = await other.get(url);
    assert.deepEqual({ status: refused.status, type: refused.body.type }, { status: 403, type: "permission" }, url);
  }
  assert.equal(calls.length, 0);
  for (const path of ["/:kind/:key/versions/:version", "/:kind/:key/compare"]) {
    const layer = builderRoutes.stack.find((l) => l.route && l.route.path === path && l.route.methods.get);
    assert.ok(layer, path);
    for (const held of ["builder.view", "builder.edit", "builder.publish"]) {
      let passed = false;
      const res = { status: () => res, json: () => res };
      layer.route.stack[0].handle({ admin: { permissions: [held] } }, res, () => {
        passed = true;
      });
      assert.equal(passed, held === "builder.view", `${path} with only ${held}`);
    }
  }
});

test("P2.1c: an administrator reaches both; the engine gets the entry and the version numbers", async () => {
  const admin = await as(1);
  const entry = { kind: "page", key: "parks", name: "parks", slug: "", contentType: "blocks" };
  assert.equal((await admin.get(`${URL}/versions/3`)).status, 200);
  assert.deepEqual(calls.pop(), { name: "readVersion", args: [entry, 3] });
  assert.equal((await admin.get(`${URL}/compare?from=1&to=3`)).status, 200);
  assert.deepEqual(calls.pop(), { name: "compare", args: [entry, 1, 3] });
  assert.equal((await admin.get("/api/builder/screen_words/sign_in/compare?from=2&to=1")).status, 200);
  assert.deepEqual(calls.pop().args, [{ kind: "screen_words", key: "sign_in", name: "sign_in", slug: "", contentType: "words" }, 2, 1]);
  // The list of versions is still its own route.
  calls = [];
  const saveHistory = versions.history;
  versions.history = async () => ({ status: "1", code: 200, type: "builder_versions", message: "Fetched.", data: { rows: [] } });
  try {
    assert.equal((await admin.get(`${URL}/versions`)).body.type, "builder_versions");
  } finally {
    versions.history = saveHistory;
  }
  assert.equal(calls.length, 0);
});

test("P2.1c: version numbers are checked before the engine is called, and the field is named", async () => {
  const admin = await as(1);
  for (const [url, field] of [
    [`${URL}/versions/0`, "version"],
    [`${URL}/versions/abc`, "version"],
    [`${URL}/versions/1.5`, "version"],
    [`${URL}/versions/1000000000`, "version"],
    [`${URL}/compare?to=3`, "from"],
    [`${URL}/compare?from=1`, "to"],
    [`${URL}/compare?from=0&to=3`, "from"],
    [`${URL}/compare?from=1&to=x`, "to"],
    [`${URL}/compare?from=2&to=2`, "to"],
  ]) {
    const result = await admin.get(url);
    assert.deepEqual({ status: result.status, type: result.body.type, field: result.body.data && result.body.data.field }, { status: 400, type: "validation", field }, url);
  }
  assert.equal((await admin.get(`${URL}/compare?from=2&to=2`)).body.message, "Choose two different versions.");
  assert.equal((await admin.get(`${URL}/compare?from=1&to=3&extra=1`)).status, 400);
  assert.equal((await admin.get("/api/builder/revision/parks/versions/1")).status, 400);
  assert.equal(calls.length, 0);
});
