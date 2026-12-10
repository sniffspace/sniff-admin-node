// Page builder P2.1d (owner's decision, 10 December 2026: a small table, dtm_page_preview), design section 17:
// "Preview tickets are random, short-lived, tied to one page and one admin, and never indexed."
// POST /api/builder/page/:key/preview makes a link to the page's open draft; DELETE ends this admin's links.
// What this file proves:
//   1. a ticket is 32 random bytes (43 characters in the link); only its SHA-256 is stored, never the ticket;
//      it works for 60 minutes (UTC); it belongs to one page and one admin;
//   2. there must be a page with an open draft of blocks; a page the Page manager still keeps is refused;
//   3. an admin keeps at most 5 working links a page (a sixth ends the oldest); links that ran out of time are
//      cleared when the next one is made, a few at a time, with no cron; other admins' and pages' links stay;
//   4. ending links ends only this admin's links for this page;
//   5. each link made or ended is in the activity log, without the ticket or its fingerprint;
//   6. the routes: signed out 401, a role without the page builder 403, builder.view only, a page only, and
//      the answer is never stored by a browser or a proxy.
// Nothing here reaches a database: the SQL is answered by a stand-in that keeps the rows in memory.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const log = require("../src/helpers/log.helper");
const { sequelize } = require("../src/bootstrap/database");
const preview = require("../src/modules/builder/builder.preview");
const builderRoutes = require("../src/modules/builder/builder.routes");
const fakeDb = require("./_fake-db");

const { SQL } = preview;
const T0 = new Date("2026-12-10T00:00:00Z");
const at = (minutes) => ({ now: new Date(T0.getTime() + minutes * 60 * 1000) });
const sha = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");
const ENTRY = { kind: "page", key: "parks", name: "Parks", slug: "", contentType: "blocks" };
const ADMIN = { id: 1, user: { id: 1 } };
const OTHER = { id: 2, user: { id: 2 } };

let pages;
let links;
let nextId;
let logged;
const saved = {};

/** The stand-in database: dtm_page main rows and drafts, and dtm_page_preview, kept in memory. */
function runSql(sql, r) {
  const gone = (keep) => {
    const before = links.length;
    links = links.filter(keep);
    return [{ affectedRows: before - links.length }, { affectedRows: before - links.length }];
  };
  switch (sql) {
    case SQL.MAIN:
      return [pages.filter((row) => row.parent_id === null && row.main_entry === r.entry), []];
    case SQL.HAS_DRAFT:
      return [pages.filter((row) => row.open_draft_of === r.main).map((row) => ({ id: row.id })), []];
    case SQL.CLEAR_EXPIRED: {
      const ended = new Set(links.filter((row) => row.expires_at <= r.now).sort((a, b) => a.expires_at.localeCompare(b.expires_at)).slice(0, 100).map((row) => row.id));
      return gone((row) => !ended.has(row.id));
    }
    case SQL.MINE:
      return [links.filter((row) => row.page_id === r.page && row.admin_id === r.admin && row.expires_at > r.now).sort((a, b) => a.expires_at.localeCompare(b.expires_at) || a.id - b.id).map((row) => ({ id: row.id })), []];
    case SQL.END_OLDEST:
      return gone((row) => !r.ids.includes(row.id));
    case SQL.INSERT:
      nextId += 1;
      links.push({ id: nextId, ticket_hash: r.hash, page_id: r.page, admin_id: r.admin, expires_at: r.expires, created_date: r.now });
      return [nextId, 1];
    case SQL.REVOKE:
      return gone((row) => !(row.page_id === r.page && row.admin_id === r.admin));
    default:
      throw new Error(`unexpected SQL: ${String(sql).slice(0, 80)}`);
  }
}

beforeEach(() => {
  pages = [
    { id: 10, parent_id: null, main_entry: "page:parks", slug: "parks", content_type: "blocks", open_draft_of: null },
    { id: 11, parent_id: 10, main_entry: null, slug: "parks", content_type: "blocks", open_draft_of: 10 },
    { id: 20, parent_id: null, main_entry: "page:home", slug: "", content_type: "blocks", open_draft_of: null },
    { id: 21, parent_id: 20, main_entry: null, slug: "", content_type: "blocks", open_draft_of: 20 },
    { id: 30, parent_id: null, main_entry: "page:dog-parks", slug: "dog-parks/sydney", content_type: "blocks", open_draft_of: null },
    { id: 31, parent_id: 30, main_entry: null, slug: "dog-parks/sydney", content_type: "blocks", open_draft_of: 30 },
    { id: 40, parent_id: null, main_entry: "page:published-only", slug: "published-only", content_type: "blocks", open_draft_of: null },
    { id: 50, parent_id: null, main_entry: "page:about", slug: "about", content_type: "page_manager", open_draft_of: null },
    { id: 51, parent_id: 50, main_entry: null, slug: "about", content_type: "page_manager", open_draft_of: 50 },
  ];
  links = [];
  nextId = 0;
  logged = [];
  Object.assign(saved, { query: sequelize.query, write: log.writeActivity, base: process.env.FRONTEND_BASE_URL });
  sequelize.query = async (sql, options = {}) => runSql(sql, options.replacements || {});
  log.writeActivity = async (entry) => {
    logged.push(entry);
  };
  process.env.FRONTEND_BASE_URL = "https://stage.example/";
});
afterEach(() => {
  sequelize.query = saved.query;
  log.writeActivity = saved.write;
  if (saved.base === undefined) delete process.env.FRONTEND_BASE_URL;
  else process.env.FRONTEND_BASE_URL = saved.base;
});

// ---------------------------------------------------------------- 1-2. making a link

test("P2.1d: a preview link is 43 random characters; only its SHA-256 is kept; it works 60 minutes for one page and one admin", async () => {
  const made = await preview.create(ENTRY, ADMIN, at(0));
  assert.deepEqual({ code: made.code, status: made.status, type: made.type }, { code: 200, status: "1", type: "builder_preview" });
  const { ticket } = made.data;
  assert.match(ticket, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual({ expires_at: made.data.expires_at, minutes: made.data.minutes }, { expires_at: "2026-12-10T01:00:00.000Z", minutes: 60 });
  assert.equal(links.length, 1);
  assert.deepEqual(links[0], { id: 1, ticket_hash: sha(ticket), page_id: 10, admin_id: 1, expires_at: "2026-12-10 01:00:00", created_date: "2026-12-10 00:00:00" });
  assert.equal(JSON.stringify(links).includes(ticket), false, "the ticket itself is never stored");
  assert.doesNotMatch(SQL.INSERT, /:ticket/);
  const again = await preview.create(ENTRY, ADMIN, at(0));
  assert.notEqual(again.data.ticket, ticket);
  assert.notEqual(links[1].ticket_hash, links[0].ticket_hash);
});

test("P2.1d: the link opens the page's address in the app; none is given without a proper app address", async () => {
  const link = async (key) => (await preview.create({ ...ENTRY, key }, ADMIN, at(0))).data;
  let made = await link("parks");
  assert.equal(made.app_url, `https://stage.example/parks?builder_preview=${made.ticket}`);
  made = await link("home");
  assert.equal(made.app_url, `https://stage.example/?builder_preview=${made.ticket}`);
  made = await link("dog-parks");
  assert.equal(made.app_url, `https://stage.example/dog-parks/sydney?builder_preview=${made.ticket}`);
  for (const base of [undefined, "", "javascript:alert(1)", "stage.example"]) {
    if (base === undefined) delete process.env.FRONTEND_BASE_URL;
    else process.env.FRONTEND_BASE_URL = base;
    made = await link("parks");
    assert.equal(made.app_url, null, String(base));
    assert.match(made.ticket, /^[A-Za-z0-9_-]{43}$/, "the ticket is still given, for the editor's own frame");
  }
});

test("P2.1d: no link without a page that has an open draft of blocks; nothing is stored when refused", async () => {
  const cases = [
    [{ ...ENTRY, key: "nowhere" }, 404, "not_found", "That page can't be found. Save it first."],
    [{ ...ENTRY, key: "published-only" }, 409, "no_draft", "There is no draft to preview: save the page first."],
    [{ ...ENTRY, key: "about" }, 409, "wrong_type", "This page is still looked after by the Page manager, so the page builder can't preview it yet."],
    [{ ...ENTRY, kind: "component", key: "price_card", contentType: "definition" }, 400, "validation", "Only a page can be previewed on its own."],
  ];
  for (const [entry, code, type, message] of cases) {
    const refused = await preview.create(entry, ADMIN, at(0));
    assert.deepEqual({ code: refused.code, status: refused.status, type: refused.type, message: refused.message }, { code, status: "0", type, message }, entry.key);
  }
  assert.equal(links.length, 0);
  assert.equal(logged.length, 0);
});

// ---------------------------------------------------------------- 3. limits and clearing

test("P2.1d: an admin keeps at most 5 working links a page; a sixth ends the oldest; others' links stay", async () => {
  await preview.create(ENTRY, OTHER, at(0));
  await preview.create({ ...ENTRY, key: "home" }, ADMIN, at(0));
  const made = [];
  const mineNow = () => links.filter((row) => row.page_id === 10 && row.admin_id === 1);
  for (let minute = 1; minute <= 7; minute += 1) {
    made.push((await preview.create(ENTRY, ADMIN, at(minute))).data.ticket);
    assert.equal(mineNow().length, Math.min(minute, 5), `after link ${minute}`);
  }
  const mine = mineNow();
  assert.equal(mine.length, 5);
  assert.deepEqual(mine.map((row) => row.ticket_hash), made.slice(2).map(sha), "the two oldest ended");
  assert.equal(links.filter((row) => row.admin_id === 2).length, 1, "a colleague's link stays");
  assert.equal(links.filter((row) => row.page_id === 20).length, 1, "a link to another page stays");
  assert.equal(preview.MAX_LIVE, 5);
});

test("P2.1d: links that ran out of time are cleared when the next one is made, a few at a time, never a working one", async () => {
  links = [
    { id: 101, ticket_hash: "a".repeat(64), page_id: 20, admin_id: 2, expires_at: "2026-12-09 22:00:00", created_date: "2026-12-09 21:00:00" },
    { id: 102, ticket_hash: "b".repeat(64), page_id: 30, admin_id: 3, expires_at: "2026-12-10 00:00:00", created_date: "2026-12-09 23:00:00" },
    { id: 103, ticket_hash: "c".repeat(64), page_id: 20, admin_id: 2, expires_at: "2026-12-10 00:00:01", created_date: "2026-12-09 23:00:01" },
  ];
  nextId = 200;
  await preview.create(ENTRY, ADMIN, at(0));
  assert.deepEqual(links.map((row) => row.id), [103, 201], "ended at or before this moment: cleared; still ahead: kept");
  assert.match(SQL.CLEAR_EXPIRED, /^DELETE FROM dtm_page_preview WHERE expires_at <= :now ORDER BY expires_at LIMIT 100$/);
  assert.match(SQL.MINE, /expires_at > :now/);
});

test("P2.1d: a link ending at this very moment no longer counts among an admin's 5", async () => {
  for (let minute = 0; minute < 5; minute += 1) await preview.create(ENTRY, ADMIN, at(minute));
  // At minute 60 the first link (made at minute 0) ends; the sixth fits without ending another.
  await preview.create(ENTRY, ADMIN, at(60));
  assert.equal(links.filter((row) => row.admin_id === 1).length, 5);
  assert.deepEqual(links.map((row) => row.created_date), ["2026-12-10 00:01:00", "2026-12-10 00:02:00", "2026-12-10 00:03:00", "2026-12-10 00:04:00", "2026-12-10 01:00:00"]);
});

test("P2.1d: every statement reads and writes only what it says, through its key, with values bound", () => {
  // The stand-in above answers each statement by its meaning, so the text itself is pinned here.
  assert.deepEqual({ ...SQL }, {
    MAIN: "SELECT id, slug, content_type FROM dtm_page WHERE main_entry = :entry",
    HAS_DRAFT: "SELECT id FROM dtm_page WHERE open_draft_of = :main",
    CLEAR_EXPIRED: "DELETE FROM dtm_page_preview WHERE expires_at <= :now ORDER BY expires_at LIMIT 100",
    MINE: "SELECT id FROM dtm_page_preview WHERE page_id = :page AND admin_id = :admin AND expires_at > :now ORDER BY expires_at, id",
    END_OLDEST: "DELETE FROM dtm_page_preview WHERE id IN (:ids)",
    INSERT: "INSERT INTO dtm_page_preview (ticket_hash, page_id, admin_id, expires_at, created_date) VALUES (:hash, :page, :admin, :expires, :now)",
    REVOKE: "DELETE FROM dtm_page_preview WHERE page_id = :page AND admin_id = :admin",
  });
  assert.equal(Object.isFrozen(SQL), true);
});

// ---------------------------------------------------------------- 4-5. ending links, and the log

test("P2.1d: ending links ends only this admin's links for this page", async () => {
  await preview.create(ENTRY, ADMIN, at(0));
  await preview.create(ENTRY, ADMIN, at(1));
  await preview.create(ENTRY, OTHER, at(0));
  await preview.create({ ...ENTRY, key: "home" }, ADMIN, at(0));
  const ended = await preview.revoke(ENTRY, ADMIN);
  assert.deepEqual({ code: ended.code, type: ended.type, data: ended.data }, { code: 200, type: "builder_preview_ended", data: { ended: 2 } });
  assert.deepEqual(links.map((row) => [row.page_id, row.admin_id]), [[10, 2], [20, 1]]);
  const none = await preview.revoke(ENTRY, ADMIN);
  assert.deepEqual(none.data, { ended: 0 });
  assert.equal((await preview.revoke({ ...ENTRY, key: "nowhere" }, ADMIN)).code, 404);
});

test("P2.1d: each link made or ended is in the activity log, without the ticket or its fingerprint", async () => {
  const made = await preview.create(ENTRY, ADMIN, at(0));
  await preview.revoke(ENTRY, ADMIN);
  assert.deepEqual(logged.map((entry) => entry.logType), ["Builder preview link made", "Builder preview links ended"]);
  assert.match(logged[0].description, /Parks \(page:parks\).*admin 1/);
  const text = JSON.stringify(logged);
  assert.equal(text.includes(made.data.ticket), false);
  assert.equal(text.includes(sha(made.data.ticket)), false);
  assert.equal(logged[0].newData.expires_at, "2026-12-10T01:00:00.000Z");
  // Nothing ended: nothing to record.
  await preview.revoke(ENTRY, ADMIN);
  assert.equal(logged.length, 2);
});

// ---------------------------------------------------------------- 6. the routes

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 9, name: "Bookings only", access_level: "admin", access_type: "selected" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "Admin", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const URL = "/api/builder/page/parks/preview";

const signedIn = async (id) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  const auth = (r) => r.set("Authorization", `Bearer ${token}`);
  return { post: (url) => auth(request(app).post(url)), delete: (url) => auth(request(app).delete(url)) };
};
const withAdmins = async (work) => {
  const db = fakeDb.install({ Roll: ROLES, ModuleAction: [], RollAction: [], User: [person(1, 1), person(5, 9)] });
  const check = laravel.checkEmailPassword;
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
  try {
    await work();
  } finally {
    db.restore();
    laravel.checkEmailPassword = check;
  }
};

test("P2.1d: signed out is 401 and a role without the page builder 403; making and ending links ask for builder.view only", async () => {
  await withAdmins(async () => {
    const other = await signedIn(5);
    for (const method of ["post", "delete"]) {
      assert.equal((await request(app)[method](URL)).status, 401, method);
      const refused = await other[method](URL);
      assert.deepEqual({ status: refused.status, type: refused.body.type }, { status: 403, type: "permission" }, method);
    }
    assert.equal(links.length, 0);
  });
  for (const method of ["post", "delete"]) {
    const layer = builderRoutes.stack.find((l) => l.route && l.route.path === "/:kind/:key/preview" && l.route.methods[method]);
    assert.ok(layer, method);
    for (const held of ["builder.view", "builder.edit", "builder.publish"]) {
      let passed = false;
      const res = { status: () => res, json: () => res };
      layer.route.stack[0].handle({ admin: { permissions: [held] } }, res, () => {
        passed = true;
      });
      assert.equal(passed, held === "builder.view", `${method} with only ${held}`);
    }
  }
});

test("P2.1d: an administrator gets a link for the signed-in admin, never stored by a browser; and can end it", async () => {
  await withAdmins(async () => {
    const admin = await signedIn(1);
    const made = await admin.post(URL);
    assert.deepEqual({ status: made.status, type: made.body.type }, { status: 200, type: "builder_preview" });
    assert.equal(made.headers["cache-control"], "no-store");
    assert.equal(links.length, 1);
    assert.equal(links[0].admin_id, 1);
    assert.equal(links[0].ticket_hash, sha(made.body.data.ticket));
    const ended = await admin.delete(URL);
    assert.deepEqual({ status: ended.status, ended: ended.body.data.ended, cache: ended.headers["cache-control"] }, { status: 200, ended: 1, cache: "no-store" });
    assert.equal(links.length, 0);
    const refused = await admin.post("/api/builder/page/published-only/preview");
    assert.deepEqual({ status: refused.status, type: refused.body.type, cache: refused.headers["cache-control"] }, { status: 409, type: "no_draft", cache: "no-store" });
  });
});

test("P2.1d: only a page can be previewed; a bad name or any body field is refused before anything is stored", async () => {
  await withAdmins(async () => {
    const admin = await signedIn(1);
    for (const [url, body, field] of [
      ["/api/builder/component/price_card/preview", null, "kind"],
      ["/api/builder/screen_words/sign_in/preview", null, "kind"],
      ["/api/builder/nope/parks/preview", null, "kind"],
      ["/api/builder/page/Parks/preview", null, "key"],
      [URL, { page_id: 20 }, "page_id"],
    ]) {
      const call = admin.post(url);
      const result = await (body ? call.send(body) : call);
      assert.deepEqual({ status: result.status, type: result.body.type, field: result.body.data && result.body.data.field }, { status: 400, type: "validation", field }, url);
    }
    for (const kind of ["component", "screen_words", "nope"]) {
      assert.equal((await admin.post(`/api/builder/${kind}/parks/preview`)).body.message, "Only a page can be previewed on its own.", kind);
    }
    assert.equal(links.length, 0);
  });
});
