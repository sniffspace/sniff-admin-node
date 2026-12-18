// Page builder P2.1a (owner's go, 9 December 2026): the admin routes over the version engine,
// /api/builder/:kind/:key. Pinned here: signed out answers 401; a role without the page builder
// answers 403 on every route; reading, changing and publishing are three permissions; every
// request is checked before the engine is called (the field is named); each engine answer keeps its
// status code; a body up to 8 MB is read and a larger one answers 413. The engine itself
// (builder.versions) is proved in tests/builder-versions.test.js, so here it is stood in for and
// only what the routes pass to it and send back is checked. Nothing reaches a database.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const { sequelize } = require("../src/bootstrap/database");
const versions = require("../src/modules/builder/builder.versions");
const { ACTIONS, PERMISSION_SET, permissionsForRole } = require("../src/config/permissions");
const builderRoutes = require("../src/modules/builder/builder.routes");
const fakeDb = require("./_fake-db");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 9, name: "Bookings only", access_level: "admin", access_type: "selected" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "Admin", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const ENGINE = ["deletePermanently", "setPageBin", "unpublishPage", "open", "history", "liveAt", "saveDraft", "publish", "schedule", "cancelSchedule", "discard", "restore", "markEditing", "stopEditing"];
const URL = "/api/builder/page/parks";

let db;
let calls;
let nextAnswer;
const saved = {};

beforeEach(() => {
  calls = [];
  nextAnswer = { status: "1", code: 200, type: "builder_ok", message: "Done.", data: { draft_token: "1.1" } };
  Object.assign(saved, { query: sequelize.query, transaction: sequelize.transaction, check: laravel.checkEmailPassword });
  for (const name of ENGINE) {
    saved[name] = versions[name];
    versions[name] = async (...args) => {
      calls.push({ name, args });
      return nextAnswer;
    };
  }
  sequelize.query = async () => [[], []];
  sequelize.transaction = async (work) => (typeof work === "function" ? work({ fake: true }) : { commit: async () => {}, rollback: async () => {} });
  db = fakeDb.install({ Roll: ROLES, ModuleAction: [], RollAction: [], User: [person(1, 1), person(5, 9)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  for (const name of ENGINE) versions[name] = saved[name];
  sequelize.query = saved.query;
  sequelize.transaction = saved.transaction;
  laravel.checkEmailPassword = saved.check;
});

const as = async (id) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  const auth = (r) => r.set("Authorization", `Bearer ${token}`);
  return { get: (url) => auth(request(app).get(url)), post: (url) => auth(request(app).post(url)), put: (url) => auth(request(app).put(url)), delete: (url) => auth(request(app).delete(url)) };
};
const PAGE = { sections: [{ id: "s1", type: "section", v: 1, props: {}, blocks: [{ id: "b1", type: "text", v: 1, props: { text: "Parks \u{1F415}" } }] }] };
/** Every route with a body that passes validation: [method, url, body, engine function, permission]. */
const ROUTES = [
  ["post", `${URL}/delete-permanently`, { confirm: true, page_id: 4, trashed_at: "2026-12-18 12:00:00", draft_token: "none", live_version: 1 }, "deletePermanently", "builder.publish"],
  ["post", `${URL}/unpublish`, { draft_token: "none", live_version: 1 }, "unpublishPage", "builder.publish"],
  ["put", `${URL}/location`, { draft_token: "none", live_version: 1, in_bin: true }, "setPageBin", "builder.publish"],
  ["get", URL, null, "open", "builder.view"],
  ["get", `${URL}/versions`, null, "history", "builder.view"],
  ["get", `${URL}/live-at?at=2026-12-09%2010:00:00`, null, "liveAt", "builder.view"],
  ["put", `${URL}/draft`, { draft_token: "none", content: PAGE }, "saveDraft", "builder.edit"],
  ["post", `${URL}/discard`, { draft_token: "1.1" }, "discard", "builder.edit"],
  ["post", `${URL}/restore`, { draft_token: "none", version: 1 }, "restore", "builder.edit"],
  ["post", `${URL}/editing`, null, "markEditing", "builder.edit"],
  ["delete", `${URL}/editing`, null, "stopEditing", "builder.edit"],
  ["post", `${URL}/publish`, { draft_token: "1.1" }, "publish", "builder.publish"],
  ["post", `${URL}/schedule`, { draft_token: "1.1", publish_at: "2026-12-25 09:00:00" }, "schedule", "builder.publish"],
  ["post", `${URL}/schedule/cancel`, { version: 2 }, "cancelSchedule", "builder.publish"],
];
const send = (client, [method, url, body]) => (body ? client[method](url).send(body) : client[method](url));

test("P2.1a: the three page builder permissions exist and only a full-access role holds them (D8: administrators only, at first)", () => {
  for (const key of ["builder.view", "builder.edit", "builder.publish"]) assert.ok(PERMISSION_SET.has(key), key);
  // Mapped to no old-admin action: a role with selected rights can never be given them by accident.
  for (const key of ["builder.view", "builder.edit", "builder.publish"]) assert.deepEqual(ACTIONS[key], [], key);
  const selected = permissionsForRole({ access_type: "selected" }, [], []);
  assert.equal(selected.filter((p) => p.startsWith("builder.")).length, 0);
  assert.equal(permissionsForRole({ access_type: "all" }, [], []).filter((p) => p.startsWith("builder.")).length, 3);
});

test("P2.1a: signed out answers 401 and a role without the page builder 403 on every route; the engine is never called", async () => {
  const other = await as(5);
  for (const route of ROUTES) {
    assert.equal((await send({ get: (u) => request(app).get(u), post: (u) => request(app).post(u), put: (u) => request(app).put(u), delete: (u) => request(app).delete(u) }, route)).status, 401, `${route[0]} ${route[1]}`);
    const refused = await send(other, route);
    assert.deepEqual({ status: refused.status, type: refused.body.type }, { status: 403, type: "permission" }, `${route[0]} ${route[1]}`);
  }
  assert.equal(calls.length, 0);
});

test("P2.1a: an administrator reaches every route; each calls its engine function with the entry and the admin", async () => {
  const admin = await as(1);
  for (const route of ROUTES) {
    calls = [];
    const result = await send(admin, route);
    assert.deepEqual({ status: result.status, success: result.body.success, type: result.body.type }, { status: 200, success: "1", type: "builder_ok" }, `${route[0]} ${route[1]}`);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, route[3]);
    if (["deletePermanently", "unpublishPage", "setPageBin"].includes(route[3])) {
      assert.equal(calls[0].args[0], "parks");
      assert.deepEqual(calls[0].args[1], route[2]);
    } else assert.deepEqual(calls[0].args[0], { kind: "page", key: "parks", name: "parks", slug: "", contentType: "blocks" });
  }
});

test("P2.1a: each kind keeps its own content type; an unknown kind or a bad key is refused before the engine", async () => {
  const admin = await as(1);
  for (const [kind, type] of [["page", "blocks"], ["shared_part", "blocks"], ["saved_section", "blocks"], ["template", "blocks"], ["component", "definition"], ["screen_words", "words"]]) {
    calls = [];
    await admin.get(`/api/builder/${kind}/main_header`);
    assert.equal(calls[0].args[0].contentType, type, kind);
  }
  calls = [];
  for (const url of ["/api/builder/revision/parks", "/api/builder/old_page/parks", "/api/builder/page/Parks", "/api/builder/page/a%20b", `/api/builder/page/${"a".repeat(101)}`]) {
    const result = await admin.get(url);
    assert.deepEqual({ status: result.status, type: result.body.type }, { status: 400, type: "validation" }, url);
  }
  assert.equal(calls.length, 0);
});

test("P2.1a: a draft carries the content whole, with the name and address for a first save; bad fields are named", async () => {
  const admin = await as(1);
  await admin.put(`${URL}/draft`).send({ draft_token: "none", note: "First", content: PAGE, name: "Dog Parks", slug: "dog-parks/sydney" });
  assert.deepEqual(calls[0].args[0], { kind: "page", key: "parks", name: "Dog Parks", slug: "dog-parks/sydney", contentType: "blocks" });
  assert.deepEqual(calls[0].args[1], { draft_token: "none", note: "First", content: PAGE });
  assert.equal(calls[0].args[2].id, 1);
  calls = [];
  const bad = [
    [{ content: PAGE }, "draft_token"],
    [{ draft_token: "1", content: PAGE }, "draft_token"],
    [{ draft_token: "none" }, "content"],
    [{ draft_token: "none", content: "text" }, "content"],
    [{ draft_token: "none", content: [1] }, "content"],
    [{ draft_token: "none", content: PAGE, note: "x".repeat(256) }, "note"],
    [{ draft_token: "none", content: PAGE, note: "<b>" }, "note"],
    [{ draft_token: "none", content: PAGE, name: "<script>" }, "name"],
    [{ draft_token: "none", content: PAGE, name: "x".repeat(501) }, "name"],
    [{ draft_token: "none", content: PAGE, slug: "/parks" }, "slug"],
    [{ draft_token: "none", content: PAGE, slug: "Parks" }, "slug"],
    [{ draft_token: "none", content: PAGE, slug: "a//b" }, "slug"],
    [{ draft_token: "none", content: PAGE, slug: "../etc" }, "slug"],
    [{ draft_token: "none", content: PAGE, extra: 1 }, "extra"],
  ];
  for (const [body, field] of bad) {
    const result = await admin.put(`${URL}/draft`).send(body);
    assert.deepEqual({ status: result.status, type: result.body.type, field: result.body.data.field }, { status: 400, type: "validation", field }, JSON.stringify(body).slice(0, 80));
  }
  assert.equal(calls.length, 0);
});

test("P2.1a: publish, schedule, cancel, restore and live-at check what they are sent", async () => {
  const admin = await as(1);
  const bad = [
    ["post", `${URL}/publish`, {}, "draft_token"],
    ["post", `${URL}/publish`, { draft_token: "none; DROP" }, "draft_token"],
    ["post", `${URL}/schedule`, { draft_token: "1.1" }, "publish_at"],
    ["post", `${URL}/schedule`, { draft_token: "1.1", publish_at: "25/12/2026 9am" }, "publish_at"],
    ["post", `${URL}/schedule`, { draft_token: "1.1", publish_at: "2026-12-25T09:00:00Z" }, "publish_at"],
    ["post", `${URL}/schedule/cancel`, {}, "version"],
    ["post", `${URL}/schedule/cancel`, { version: 0 }, "version"],
    ["post", `${URL}/schedule/cancel`, { version: 1.5 }, "version"],
    ["post", `${URL}/restore`, { draft_token: "none", version: 0 }, "version"],
    ["post", `${URL}/restore`, { draft_token: "none", version: "one" }, "version"],
    ["get", `${URL}/live-at`, null, "at"],
    ["get", `${URL}/live-at?at=yesterday`, null, "at"],
    ["get", `${URL}/versions?per_page=7`, null, "per_page"],
  ];
  for (const route of bad) {
    const result = await send(admin, route);
    assert.deepEqual({ status: result.status, type: result.body.type, field: result.body.data.field }, { status: 400, type: "validation", field: route[3] }, `${route[1]} ${JSON.stringify(route[2])}`);
  }
  assert.equal(calls.length, 0);
  await admin.post(`${URL}/schedule`).send({ draft_token: "1.1", publish_at: "2026-12-25 09:00:00" });
  assert.deepEqual(calls[0].args[1], { draft_token: "1.1", publish_at: "2026-12-25 09:00:00" });
  await admin.post(`${URL}/schedule/cancel`).send({ version: 2 });
  assert.equal(calls[1].args[1], 2);
  await admin.get(`${URL}/live-at?at=2026-12-09%2010:00:00`);
  assert.equal(calls[2].args[1], "2026-12-09 10:00:00");
  await admin.get(`${URL}/versions?page=2&per_page=25`);
  assert.deepEqual(calls[3].args[1], { page: 2, perPage: 25 });
});

test("P2.1a: each engine answer keeps its status code and its data", async () => {
  const admin = await as(1);
  for (const [code, type] of [[400, "not_json"], [404, "no_draft"], [409, "changed"], [409, "busy"], [413, "too_large"]]) {
    nextAnswer = { status: "0", code, type, message: "No.", data: { draft_token: "2.3" } };
    const result = await admin.post(`${URL}/publish`).send({ draft_token: "1.1" });
    assert.deepEqual({ status: result.status, success: result.body.success, type: result.body.type, data: result.body.data }, { status: code, success: "0", type, data: { draft_token: "2.3" } });
  }
});

test("P2.1a: a draft body up to 8 MB is read; a larger one answers 413 and the engine is not called", async () => {
  const admin = await as(1);
  // A screen's words are not blocks, so only the size matters here.
  const WORDS = "/api/builder/screen_words/booking_detail_copy";
  const body = (bytes) => ({ draft_token: "none", content: { t: "x".repeat(bytes) } });
  assert.equal((await admin.put(`${WORDS}/draft`).send(body(7 * 1024 * 1024))).status, 200);
  assert.equal(calls.length, 1);
  const over = await admin.put(`${WORDS}/draft`).send(body(8 * 1024 * 1024));
  assert.deepEqual({ status: over.status, type: over.body.type }, { status: 413, type: "payload_too_large" });
  assert.equal(calls.length, 1);
  // Every other route keeps its own limit: the larger one is the builder's alone.
  assert.equal((await admin.post("/api/auth/sign-in").send({ email: "u1@t.example", password: "x".repeat(2 * 1024 * 1024) })).status, 413);
});

test("P2.1a: a database error inside the engine answers 500 without its details", async () => {
  const admin = await as(1);
  versions.publish = async () => {
    throw new Error("ER_LOCK_WAIT_TIMEOUT: SELECT secret FROM dtm_page");
  };
  const result = await admin.post(`${URL}/publish`).send({ draft_token: "1.1" });
  assert.equal(result.status, 500);
  assert.equal(JSON.stringify(result.body).includes("dtm_page"), false);
});

test("P2.1a: each route asks for exactly its own permission: editing does not allow publishing, and reading allows neither", () => {
  const all = ["builder.view", "builder.edit", "builder.publish"];
  for (const [method, url, , engine, needed] of ROUTES) {
    const kind = ["deletePermanently", "unpublishPage", "setPageBin"].includes(engine) ? "page" : ":kind";
    const path = `/${kind}/:key${url.slice(URL.length).split("?")[0]}`;
    const layer = builderRoutes.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
    assert.ok(layer, `${method} ${path}`);
    for (const held of all) {
      let passed = false;
      const res = { status: () => res, json: () => res };
      layer.route.stack[0].handle({ admin: { permissions: [held] } }, res, () => {
        passed = true;
      });
      assert.equal(passed, held === needed, `${method} ${path} with only ${held}`);
    }
  }
});

test("P2.1a: only a page has an address: one sent for another kind is not kept", async () => {
  const admin = await as(1);
  await admin.put("/api/builder/component/price_card/draft").send({ draft_token: "none", content: { blocks: [] }, name: "Price card", slug: "price-card" });
  assert.deepEqual(calls[0].args[0], { kind: "component", key: "price_card", name: "Price card", slug: "", contentType: "definition" });
});

test("P2.2: a draft of blocks is checked before the engine: a bad block answers 400 with every problem and its place", async () => {
  const admin = await as(1);
  const bad = { sections: [{ id: "s1", type: "section", v: 1, props: {}, blocks: [{ id: "b1", type: "button", v: 1, props: { label: "Go", href: "javascript:alert(1)" } }, { id: "b2", type: "marquee", v: 1 }] }] };
  const result = await admin.put(`${URL}/draft`).send({ draft_token: "none", content: bad });
  assert.deepEqual({ status: result.status, type: result.body.type, field: result.body.data.field }, { status: 400, type: "blocks_invalid", field: "sections[0].blocks[0].props.href" });
  assert.deepEqual(result.body.data.errors.map((e) => e.code), ["bad_link", "unknown_type"]);
  assert.equal(calls.length, 0);
});

test("P2.2: rich text reaches the engine cleaned, and the answer names what was cleaned; a draft may be unfinished", async () => {
  const admin = await as(1);
  const dirty = { sections: [{ id: "s1", type: "section", v: 1, props: {}, blocks: [{ id: "b1", type: "rich_text", v: 1, props: { html: "<p>Hi<script>alert(1)</script></p>" } }, { id: "b2", type: "heading", v: 1, props: { text: "" } }] }] };
  const result = await admin.put(`${URL}/draft`).send({ draft_token: "none", content: dirty });
  assert.equal(result.status, 200);
  assert.equal(JSON.stringify(calls[0].args[1].content).includes("script"), false);
  assert.deepEqual(result.body.data.cleaned, ["sections[0].blocks[0].props.html"]);
});

test("P2.2: publish and schedule hand the engine the full check, which refuses an unfinished page", async () => {
  const admin = await as(1);
  await admin.post(`${URL}/publish`).send({ draft_token: "1.1" });
  await admin.post(`${URL}/schedule`).send({ draft_token: "1.1", publish_at: "2026-12-25 09:00:00" });
  for (const call of calls) {
    const { check } = call.args[3];
    assert.equal(check(PAGE), null, call.name);
    const refused = check({ sections: [{ id: "s1", type: "section", v: 1, props: {}, blocks: [{ id: "b1", type: "heading", v: 1, props: { text: "" } }] }] });
    assert.deepEqual({ code: refused.code, type: refused.type, first: refused.data.errors[0].code, field: refused.data.field }, { code: 400, type: "blocks_invalid", first: "required", field: "sections[0].blocks[0].props.text" });
  }
  calls = [];
  await admin.post("/api/builder/component/price_card/publish").send({ draft_token: "1.1" });
  assert.equal(calls[0].args[3].check, undefined, "a component's definition gets its own check in Phase 5");
});

test("P2.2: the picture and embed allow-lists come from the server's settings; a setting that is not an https origin is left out", () => {
  const config = require("../src/modules/builder/builder.config");
  const kept = { media: process.env.BUILDER_MEDIA_ORIGINS, embed: process.env.BUILDER_EMBED_HOSTS };
  try {
    delete process.env.BUILDER_MEDIA_ORIGINS;
    delete process.env.BUILDER_EMBED_HOSTS;
    assert.deepEqual(config.checkOptions(), { mediaOrigins: [], embedHosts: [] });
    process.env.BUILDER_MEDIA_ORIGINS = " https://media.sniffspace.example , http://plain.example, https://cdn.example/path, javascript:x, https://b.example:8443 ";
    process.env.BUILDER_EMBED_HOSTS = "www.google.com, https://bad.example, *.evil.example, player.vimeo.com";
    assert.deepEqual(config.checkOptions(), { mediaOrigins: ["https://media.sniffspace.example", "https://b.example:8443"], embedHosts: ["www.google.com", "player.vimeo.com"] });
  } finally {
    for (const [key, name] of [["media", "BUILDER_MEDIA_ORIGINS"], ["embed", "BUILDER_EMBED_HOSTS"]]) {
      if (kept[key] === undefined) delete process.env[name];
      else process.env[name] = kept[key];
    }
  }
});

test("P2.3b: only a page or a template may show a Saved section; a Saved section or a header may not hold one", async () => {
  const admin = await as(1);
  const content = { sections: [{ id: "x1", type: "saved_section", v: 1, props: { key: "guest_acknowledgement" } }] };
  assert.equal((await admin.put(`${URL}/draft`).send({ draft_token: "none", content })).status, 200);
  assert.equal((await admin.put("/api/builder/template/landing/draft").send({ draft_token: "none", content })).status, 200);
  for (const kind of ["saved_section", "shared_part"]) {
    const refused = await admin.put(`/api/builder/${kind}/some_part/draft`).send({ draft_token: "none", content });
    assert.deepEqual([refused.status, refused.body.data.errors[0].code], [400, "not_allowed_here"], kind);
  }
  calls = [];
  await admin.post("/api/builder/saved_section/some_part/publish").send({ draft_token: "1.1" });
  assert.equal(calls[0].args[3].check(content).data.errors[0].code, "not_allowed_here");
});

// P2.3c: a screen's words get their own check, at save (draft) and at publish and schedule (publish).
const WORDS_URL = "/api/builder/screen_words/booking_detail";
const screenWords = (value) => ({ managed_content: { text: { reschedule_title: { enabled: true, value } } } });

test("P2.3c: a draft of screen words is checked before the engine: a word with a tag answers 400 with its place", async () => {
  const admin = await as(1);
  const refused = await admin.put(`${WORDS_URL}/draft`).send({ draft_token: "none", content: screenWords("<b>Reschedule</b>") });
  assert.deepEqual(
    { status: refused.status, type: refused.body.type, field: refused.body.data.field, codes: refused.body.data.errors.map((e) => e.code), more: refused.body.data.more },
    { status: 400, type: "words_invalid", field: "managed_content.text.reschedule_title.value", codes: ["not_plain"], more: false },
  );
  assert.equal(refused.body.message, "This text can't contain HTML tags.");
  assert.equal(calls.length, 0);
  const fine = await admin.put(`${WORDS_URL}/draft`).send({ draft_token: "none", content: screenWords("Change your booking time") });
  assert.equal(fine.status, 200);
  assert.deepEqual(calls[0].args[1].content, screenWords("Change your booking time"), "the words reach the engine as sent");
  assert.deepEqual(calls[0].args[0], { kind: "screen_words", key: "booking_detail", name: "booking_detail", slug: "", contentType: "words" });
});

test("P2.3c: publish and schedule hand the engine the words check, which refuses words that are missing or empty", async () => {
  const admin = await as(1);
  await admin.post(`${WORDS_URL}/publish`).send({ draft_token: "1.1" });
  await admin.post(`${WORDS_URL}/schedule`).send({ draft_token: "1.1", publish_at: "2026-12-25 09:00:00" });
  assert.equal(calls.length, 2);
  for (const call of calls) {
    const { check } = call.args[3];
    assert.equal(check(screenWords("Change your booking time")), null, call.name);
    const empty = check(screenWords(""));
    assert.deepEqual({ code: empty.code, type: empty.type, field: empty.data.field, first: empty.data.errors[0].code }, { code: 400, type: "words_invalid", field: "managed_content.text.reschedule_title.value", first: "required" });
    assert.equal(check({}).data.field, "managed_content", call.name);
  }
});
