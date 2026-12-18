// Media (myAdmin's newsroom module, owner 30 Nov 2026): rights, validation, the exact SQL of each
// read and write, old formatted text left untouched, and uploads written only inside the app's
// media folder as a re-encoded picture or a real PDF. SQL is stubbed; uploads go to a temp folder.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const request = require("supertest");
const sharp = require("sharp");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const { sequelize } = require("../src/bootstrap/database");
const fakeDb = require("./_fake-db");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 7, name: "Media reader", access_level: "admin", access_type: "selected" },
  { id: 9, name: "Nothing", access_level: "admin", access_type: "selected" },
];
const ACTIONS = [{ id: 401, module_key: "mod_newsroom", action: "newsroom_list" }];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const ITEM = (o) => ({ id: 12, name: "Sunday paper", mediaurl: "https://news.example/a", mediatype: 1, publishdate: "2026-10-05", description: "<p>Old <b>formatted</b> text</p>", image_name: "paper.jpg", image_title: "Front page", image_alt: "The front page", sort_order: 4, status: "1", created_date: "2026-10-05 09:00:00", updated_date: "2026-10-06 10:00:00", ...o });

let db;
let sqls;
let stored;
let mediaDir;
const saved = {};
beforeEach(() => {
  authHelper.resetLockouts();
  sqls = [];
  stored = ITEM();
  mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "media-qc-"));
  Object.assign(saved, { query: sequelize.query, transaction: sequelize.transaction, check: laravel.checkEmailPassword, dir: process.env.APP_MEDIA_DIR, base: process.env.LIVE_BACKEND_BASE_URL, own: process.env.BACKEND_BASE_URL });
  process.env.APP_MEDIA_DIR = mediaDir;
  // The pictures are served by the app server (LIVE_BACKEND_BASE_URL); BACKEND_BASE_URL is this admin's own address
  // (email templates) and must never be used for them (owner, 8 Dec 2026).
  process.env.LIVE_BACKEND_BASE_URL = "https://api.example.test/";
  process.env.BACKEND_BASE_URL = "http://localhost:3004";
  sequelize.transaction = async (work) => (typeof work === "function" ? work({ fake: true }) : { commit: async () => {}, rollback: async () => {} });
  sequelize.query = async (sql, options = {}) => {
    const text = String(sql).replace(/\s+/g, " ").trim();
    sqls.push({ sql: text, replacements: options.replacements || {} });
    if (text.includes("GET_LOCK")) return [[{ got: 1 }], []];
    if (text.includes("COUNT(*) AS total FROM dtm_newsroom")) return [[{ total: 31 }], []];
    if (text.includes("COALESCE(MAX(id), 0) + 1")) return [[{ id: 40, sort_order: 9 }], []];
    if (/^SELECT id, name, .* FROM dtm_newsroom WHERE id = :id/.test(text)) return [stored && Number(options.replacements.id) === 12 ? [stored] : [], []];
    if (/^SELECT id, name, .* FROM dtm_newsroom/.test(text)) return [[ITEM(), ITEM({ id: 11, mediatype: 2, mediaurl: "report 1.pdf", status: "0", image_name: "", description: "Plain" })], []];
    return [[], []];
  };
  db = fakeDb.install({ Roll: ROLES, ModuleAction: ACTIONS, RollAction: [{ roll_id: 7, action_id: 401 }], User: [person(1, 1), person(4, 7), person(5, 9)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  sequelize.query = saved.query;
  sequelize.transaction = saved.transaction;
  laravel.checkEmailPassword = saved.check;
  if (saved.dir === undefined) delete process.env.APP_MEDIA_DIR;
  else process.env.APP_MEDIA_DIR = saved.dir;
  for (const [key, name] of [["base", "LIVE_BACKEND_BASE_URL"], ["own", "BACKEND_BASE_URL"]]) {
    if (saved[key] === undefined) delete process.env[name];
    else process.env[name] = saved[key];
  }
  fs.rmSync(mediaDir, { recursive: true, force: true });
});

const as = async (id) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  const auth = (r) => r.set("Authorization", `Bearer ${token}`);
  return { get: (url) => auth(request(app).get(url)), post: (url) => auth(request(app).post(url)), put: (url) => auth(request(app).put(url)), patch: (url) => auth(request(app).patch(url)) };
};
const BODY = (o) => ({ name: "New item", publish_date: "2026-11-30", media_type: "link", link: "https://news.example/b", description: "Plain words", image_title: "", image_alt: "", enabled: true, ...o });
const write = (start) => sqls.find((s) => s.sql.startsWith(start));

test("rights: signed out 401; no right 403; media.view reads but cannot change; an administrator does both", async () => {
  assert.equal((await request(app).get("/api/media")).status, 401);
  assert.equal((await (await as(5)).get("/api/media")).status, 403);
  const reader = await as(4);
  assert.equal((await reader.get("/api/media")).status, 200);
  assert.equal((await reader.get("/api/media/12")).status, 200);
  assert.equal((await reader.post("/api/media").send(BODY())).status, 403);
  assert.equal((await reader.put("/api/media/12").send(BODY())).status, 403);
  assert.equal((await reader.patch("/api/media/12/status").send({ enabled: false })).status, 403);
  assert.equal((await reader.post("/api/media/12/delete").send({ confirm: "DELETE" })).status, 403);
  assert.equal((await reader.post("/api/media/12/image").attach("file", Buffer.from("x"), "a.jpg")).status, 403);
  assert.equal((await (await as(1)).get("/api/media")).status, 200);
});

test("the list: search and status reach the query bound, the rows carry the app's own file addresses", async () => {
  const res = await (await as(1)).get("/api/media?search=sun%25day&status=enabled&sort=publish_date&order=asc&page=2&per_page=10");
  const rows = sqls.find((s) => s.sql.includes("ORDER BY"));
  assert.match(rows.sql, /FROM dtm_newsroom WHERE \(\(name LIKE :like0\)\) AND status = '1' ORDER BY publishdate ASC, id DESC LIMIT :limit OFFSET :offset$/);
  assert.equal(rows.replacements.like0, "%sun\\%day%", "one word, matched anywhere (owner, 18 Dec 2026)");
  assert.equal(rows.replacements.offset, 10);
  assert.equal(res.body.data.total, 31);
  assert.equal(res.body.data.total_pages, 4);
  const [link, pdf] = res.body.data.rows;
  assert.equal(link.media_type, "link");
  assert.equal(link.url, "https://news.example/a");
  assert.equal(link.image_url, "https://api.example.test/media/newsroom/paper.jpg");
  assert.equal(link.publish_date, "2026-10-05");
  assert.equal(link.description_has_markup, true);
  assert.equal(pdf.media_type, "pdf");
  assert.equal(pdf.pdf_name, "report 1.pdf");
  assert.equal(pdf.url, "https://api.example.test/media/pdf/newsroom/report%201.pdf");
  assert.equal(pdf.image_url, null);
  assert.equal(pdf.enabled, false);
});

test("one item: 404 for an unknown id, and it says whether uploads are set up on this server", async () => {
  const admin = await as(1);
  assert.equal((await admin.get("/api/media/99")).status, 404);
  assert.equal((await admin.get("/api/media/12")).body.data.uploads_ready, true);
  delete process.env.APP_MEDIA_DIR;
  assert.equal((await admin.get("/api/media/12")).body.data.uploads_ready, false);
});

test("validation: title, date, kind, link, picture words, sort order and the shown switch, each in plain words", async () => {
  const admin = await as(1);
  for (const [change, words] of [
    [{ name: "" }, /enter a title/i],
    [{ name: "a".repeat(501) }, /up to 500 characters/i],
    [{ name: "<b>x</b>" }, /can't contain < or >/i],
    [{ publish_date: "2026-02-30" }, /real date/i],
    [{ media_type: "video" }, /links to an article or holds a PDF/i],
    [{ link: "javascript:alert(1)" }, /must start with http/i],
    [{ link: "news.example" }, /must start with http/i],
    [{ image_alt: "a".repeat(101) }, /up to 100 characters/i],
    [{ sort_order: -1 }, /cannot be below 0/i],
    [{ enabled: "maybe" }, /true or false/i],
    [{ description: "typed <script>" }, /can't contain < or >/i],
  ]) {
    const res = await admin.post("/api/media").send(BODY(change));
    assert.equal(res.status, 400, JSON.stringify(change));
    assert.match(String(res.body.message), words, JSON.stringify(change));
  }
  assert.ok(!write("INSERT INTO dtm_newsroom"), "nothing was written for a refused request");
});

test("create: the id and the sort position are read under the lock, every value is bound, an empty picture name is stored", async () => {
  const res = await (await as(1)).post("/api/media").send(BODY({ link: "" }));
  assert.equal(res.status, 200, String(res.body.message));
  assert.equal(res.body.data.id, 40);
  assert.ok(sqls.findIndex((s) => s.sql.includes("GET_LOCK")) < sqls.findIndex((s) => s.sql.includes("COALESCE(MAX(id), 0) + 1")));
  assert.match(write("SELECT COALESCE(MAX(id), 0) + 1").sql, /FOR UPDATE$/);
  const insert = write("INSERT INTO dtm_newsroom");
  assert.doesNotMatch(insert.sql, /New item|Plain words/, "values are bound, never pasted into SQL");
  assert.deepEqual(
    { ...insert.replacements, created_date: "x", updated_date: "x" },
    { id: 40, name: "New item", mediaurl: "", mediatype: 1, publishdate: "2026-11-30", description: "Plain words", image_name: "", image_title: "", image_alt: "", sort_order: 9, status: "1", created_date: "x", updated_date: "x", user_id: 1 },
  );
  assert.match(insert.replacements.created_date, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test("edit: old formatted text left untouched is kept; the same item with newly typed markup is refused; a PDF item keeps its file", async () => {
  const admin = await as(1);
  let res = await admin.put("/api/media/12").send(BODY({ description: ITEM().description, publish_date: "2026-10-07", sort_order: 2, enabled: false }));
  assert.equal(res.status, 200, String(res.body.message));
  const update = write("UPDATE dtm_newsroom SET name");
  assert.equal(update.replacements.description, ITEM().description);
  assert.equal(update.replacements.publishdate, "2026-10-07");
  assert.equal(update.replacements.status, "0");
  assert.equal(update.replacements.sort_order, 2);
  res = await admin.put("/api/media/12").send(BODY({ description: "<p>changed</p>" }));
  assert.equal(res.status, 400);
  stored = ITEM({ mediatype: 2, mediaurl: "report.pdf" });
  sqls = [];
  await admin.put("/api/media/12").send(BODY({ media_type: "pdf", link: "https://ignored.example" }));
  assert.equal(write("UPDATE dtm_newsroom SET name").replacements.mediaurl, "report.pdf", "a PDF item's file name changes only by an upload");
  assert.equal((await admin.put("/api/media/99").send(BODY())).status, 404);
});

test("show / hide and delete: a real true or false; DELETE must be typed; the files are never removed", async () => {
  const admin = await as(1);
  assert.equal((await admin.patch("/api/media/12/status").send({ enabled: "yes please" })).status, 400);
  assert.equal((await admin.patch("/api/media/12/status").send({ enabled: false })).status, 200);
  assert.equal(write("UPDATE dtm_newsroom SET status").replacements.status, "0");
  assert.equal((await admin.post("/api/media/12/delete").send({ confirm: "delete" })).status, 400);
  assert.ok(!write("DELETE FROM dtm_newsroom"));
  fs.mkdirSync(path.join(mediaDir, "newsroom"), { recursive: true });
  fs.writeFileSync(path.join(mediaDir, "newsroom", "paper.jpg"), "kept");
  assert.equal((await admin.post("/api/media/12/delete").send({ confirm: "DELETE" })).status, 200);
  assert.deepEqual(write("DELETE FROM dtm_newsroom").replacements, { id: 12 });
  assert.equal(fs.readFileSync(path.join(mediaDir, "newsroom", "paper.jpg"), "utf8"), "kept");
});

test("picture upload: re-encoded into the app's newsroom folder under a safe name, and the item points at it", async () => {
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#1a7f37" } }).png().toBuffer();
  const res = await (await as(1)).post("/api/media/12/image").attach("file", png, "../../Front Page!.png");
  assert.equal(res.status, 200, String(res.body.message));
  const name = res.body.data.name;
  assert.match(name, /^Front-Page-[0-9a-f]{8}\.png$/);
  assert.deepEqual(fs.readdirSync(path.join(mediaDir, "newsroom")), [name], "written inside the newsroom folder, nowhere else");
  assert.equal((await sharp(path.join(mediaDir, "newsroom", name)).metadata()).format, "png");
  assert.equal(res.body.data.url, `https://api.example.test/media/newsroom/${name}`);
  assert.equal(write("UPDATE dtm_newsroom SET image_name").replacements.stored, name);
});

test("uploads refuse: a file that is not a picture, a wrong type, a disguised name, a fake PDF, an unknown item, and a server with no media folder", async () => {
  const admin = await as(1);
  for (const [url, data, name, words] of [
    ["/api/media/12/image", Buffer.from("not a picture"), "a.jpg", /not a valid picture/i],
    ["/api/media/12/image", Buffer.from("x"), "a.gif", /only jpg, png or webp/i],
    ["/api/media/12/image", Buffer.from("x"), "a.php.jpg", /file name is not allowed/i],
    ["/api/media/12/pdf", Buffer.from("<html>"), "a.pdf", /only a pdf/i],
    ["/api/media/12/pdf", Buffer.from("%PDF-1.7"), "a.txt", /only a pdf/i],
  ]) {
    const res = await admin.post(url).attach("file", data, name);
    assert.equal(res.status, 400, name);
    assert.match(String(res.body.message), words, name);
  }
  assert.equal((await admin.post("/api/media/99/pdf").attach("file", Buffer.from("%PDF-1.7 body"), "a.pdf")).status, 404);
  assert.deepEqual(fs.readdirSync(mediaDir), [], "nothing reached the disk for a refused upload");
  const good = await admin.post("/api/media/12/pdf").attach("file", Buffer.from("%PDF-1.7 body"), "Annual Report.pdf");
  assert.equal(good.status, 200, String(good.body.message));
  assert.match(good.body.data.name, /^Annual-Report-[0-9a-f]{8}\.pdf$/);
  assert.equal(write("UPDATE dtm_newsroom SET mediaurl").replacements.stored, good.body.data.name);
  delete process.env.APP_MEDIA_DIR;
  const off = await admin.post("/api/media/12/pdf").attach("file", Buffer.from("%PDF-1.7 body"), "a.pdf");
  assert.equal(off.status, 503);
  assert.match(String(off.body.message), /not set up on this server/i);
});
