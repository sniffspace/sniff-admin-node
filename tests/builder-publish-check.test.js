// The publish check that needs the database (design 14, P4.6): links to pages that visitors can't open, and
// the title and description for search engines. It only reads. Nothing here reaches a real database.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const { sequelize } = require("../src/bootstrap/database");
const { SQL, publishCheck } = require("../src/modules/builder/builder.publishCheck");
const fakeDb = require("./_fake-db");

const PAGES = [
  { entry_key: "live", page_address: "quiet-parks", name: "Quiet parks", state: "published", deleted_date: null },
  { entry_key: "bin", page_address: "old-parks", name: "Old parks", state: "published", deleted_date: "2026-12-01 10:00:00" },
  { entry_key: "draft", page_address: "new-parks", name: "New parks", state: "unpublished", deleted_date: null },
  { entry_key: "moved", page_address: "moved-parks", name: "Moved parks", state: "published", deleted_date: "2026-12-01 10:00:00" },
];
const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 9, name: "Bookings only", access_level: "admin", access_type: "selected" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "Admin", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const URL = "/api/builder/page/park/publish-check";
const real = { query: sequelize.query, check: laravel.checkEmailPassword };
let asked;
let seo;
let same;
let db;

beforeEach(() => {
  asked = [];
  seo = [{ title: "Park", description: "A quiet park" }];
  same = [];
  sequelize.query = async (sql, { replacements } = {}) => {
    if (!Object.values(SQL).includes(sql)) return [[], []];
    asked.push({ sql, replacements });
    if (sql === SQL.PAGES) return [PAGES.filter((page) => replacements.addresses.includes(page.page_address))];
    if (sql === SQL.REDIRECTS) return [["/moved-parks", "/short"].filter((from) => replacements.paths.includes(from)).map((from_path) => ({ from_path }))];
    if (sql === SQL.SEO) return [seo];
    if (sql === SQL.SAME_TITLE) return [same];
    return [[{ entry_key: "about", name: "About us", deleted_date: null }, { entry_key: "gone", name: "Gone", deleted_date: "2026-12-01 10:00:00" }].filter((page) => replacements.entries.includes(`page:${page.entry_key}`))];
  };
  db = fakeDb.install({ Roll: ROLES, ModuleAction: [], RollAction: [], User: [person(1, 1), person(5, 9)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  sequelize.query = real.query;
  laravel.checkEmailPassword = real.check;
});
const check = async (...links) => (await publishCheck("park", links)).data;
const send = async (id, body) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  return request(app).post(URL).set("Authorization", `Bearer ${token}`).send(body);
};

test("links that visitors can open are not reported", async () => {
  assert.deepEqual((await check("/", "/find-a-space/nsw", "/quiet-parks", "/short", "/moved-parks", "/files/map.pdf", "#top", "https://example.org/x", "mailto:a@example.org")).links, []);
});

test("a page in the bin, a page not published yet and an unknown address are told apart", async () => {
  assert.deepEqual((await check("/old-parks", "/new-parks", "/nowhere")).links, [
    { address: "/old-parks", problem: "bin", name: "Old parks" },
    { address: "/new-parks", problem: "unpublished", name: "New parks" },
    { address: "/nowhere", problem: "unknown", name: null },
  ]);
});

test("a page may link to itself before its first publish", async () => {
  assert.deepEqual((await publishCheck("draft", ["/new-parks"])).data.links, []);
});

test("the part after ? or #, a closing slash and capital letters do not change the page", async () => {
  const { links } = await check("/Quiet-Parks/?from=home#map", "/old-parks/#hours", "/old-parks?a=1");
  assert.deepEqual(links.map((link) => [link.address, link.problem]), [["/old-parks/#hours", "bin"], ["/old-parks?a=1", "bin"]]);
  assert.deepEqual(asked.find((query) => query.sql === SQL.PAGES).replacements.addresses, ["quiet-parks", "old-parks"]);
});

test("without links to look up, no page or redirect is read", async () => {
  await check("/", "https://example.org");
  assert.equal(asked.some(({ sql }) => sql === SQL.PAGES || sql === SQL.REDIRECTS), false);
});

test("the check only reads, with bound values", async () => {
  await check("/x' OR 1=1 --");
  for (const sql of Object.values(SQL)) {
    assert.match(sql, /^SELECT /);
    assert.doesNotMatch(sql, /\$\{|OR 1=1/);
  }
});

test("a missing title or description is reported", async () => {
  seo = [];
  assert.deepEqual((await check()).seo, { title: false, description: false, same_title: [] });
  assert.equal(asked.some(({ sql }) => sql === SQL.SAME_TITLE), false);
  seo = [{ title: "  ", description: "Words" }];
  assert.deepEqual((await check()).seo, { title: false, description: true, same_title: [] });
});

test("a title other pages use names those pages, but not a page in the bin", async () => {
  same = [{ page_key: "about" }, { page_key: "gone" }, { page_key: "home" }];
  assert.deepEqual((await check()).seo, { title: true, description: true, same_title: ["About us", "home"] });
  assert.deepEqual(asked.find(({ sql }) => sql === SQL.SAME_TITLE).replacements, { title: "Park", key: "park" });
});

test("the route needs a signed-in admin with the page builder, and at most 200 links", async () => {
  assert.equal((await request(app).post(URL).send({ links: [] })).status, 401);
  assert.equal((await send(5, { links: [] })).status, 403);
  const good = await send(1, { links: Array(200).fill("/old-parks") });
  assert.equal(good.status, 200);
  assert.equal(good.body.success, "1");
  assert.equal(good.body.data.links.length, 1);
  assert.match(good.headers["cache-control"], /no-store/);
  assert.equal((await send(1, { links: Array(201).fill("/old-parks") })).status, 400);
  assert.equal((await send(1, { links: ["/" + "a".repeat(2000)] })).status, 400);
  assert.equal((await send(1, { links: ["/" + "a".repeat(1999)] })).status, 200);
  assert.equal((await send(1, {})).status, 400);
});
