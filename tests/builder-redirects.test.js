// Page builder P2.1e (10 December 2026), design sections 13.3 and D15: old addresses that forward to a page or to
// another address (dtm_page_redirect). sniff-node reads them as they are saved (P2.3a), so a redirect is live the
// moment it is stored: there is no draft. /api/builder/redirects in node-admin.
// What this file proves:
//   1. adding: a redirect to a page or to an address is stored exactly, made "manual" by the signed-in admin on the
//      Sydney clock, and logged;
//   2. what is refused, with nothing written: an old address already in use or held by a redirect in the bin, the
//      address of a page (the page would always win), a redirect to itself, a page that is missing or in the bin,
//      and a chain or a loop in either direction (visitors would be sent twice, or round for ever);
//   3. the form of every field: an old address sniff-node can match, a site address or an https link, one target,
//      301 or 302, and no field the form does not have;
//   4. changing, binning and restoring: the same checks, a redirect in the bin keeps its address, a second bin or
//      restore changes nothing, and each change is logged with what it was;
//   5. two admins at once: every change runs under one named lock, and a busy lock changes nothing;
//   6. the list: every column sorts on the server and ends on the id, empty targets last, filters and a search
//      whose % and _ are taken literally;
//   7. the routes: signed out 401, no page builder 403, builder.view to read and builder.publish to change, and they
//      are reached before the page builder's /:kind/:key routes.
// Nothing here reaches a database: the SQL is answered by a stand-in that keeps the rows in memory.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const log = require("../src/helpers/log.helper");
const { sequelize } = require("../src/bootstrap/database");
const redirects = require("../src/modules/builder/builder.redirects");
const v = require("../src/modules/builder/builder.validator");
const builderRoutes = require("../src/modules/builder/builder.routes");
const fakeDb = require("./_fake-db");

const { SQL } = redirects;
const NOW = new Date("2026-12-10T00:00:00Z"); // 11:00:00 in Sydney (daylight saving)
const SYDNEY_NOW = "2026-12-10 11:00:00";
const at = { now: NOW };
const ADMIN = { id: 1, user: { id: 1 } };

let pages;
let rows;
let nextId;
let logged;
let lockFree;
let lockCalls;
let listCalls;
const saved = {};

const lower = (text) => String(text).toLowerCase();
const pageById = (id) => pages.find((p) => p.id === id && p.kind === "page" && p.parent_id === null) || null;
const joined = (row) => {
  const page = row.to_page_id === null ? null : pageById(row.to_page_id);
  return { ...row, to_key: page ? page.entry_key : null, to_name: page ? page.name : null, to_slug: page ? page.slug : null, to_page_deleted: page ? page.deleted_date : null };
};

/** The stand-in database: dtm_page main rows, dtm_page_redirect and the named lock, kept in memory. */
function runSql(sql, r) {
  switch (sql) {
    case "SELECT GET_LOCK(:lockKey, :timeoutSeconds) AS got":
      lockCalls.push(r.lockKey);
      return [[{ got: lockFree ? 1 : 0 }], []];
    case "SELECT RELEASE_LOCK(:lockKey)":
      return [[{ released: 1 }], []];
    case SQL.BY_ID:
      return [rows.filter((row) => row.id === r.id).map(joined), []];
    case SQL.BY_FROM:
      return [rows.filter((row) => lower(row.from_path) === lower(r.from)).map((row) => ({ id: row.id, deleted_date: row.deleted_date })), []];
    case SQL.PAGE_AT:
      return [pages.filter((p) => p.kind === "page" && p.parent_id === null && p.slug === r.address).map((p) => ({ entry_key: p.entry_key, name: p.name })), []];
    case SQL.TARGET_PAGE:
      return [pages.filter((p) => p.kind === "page" && p.parent_id === null && `page:${p.entry_key}` === r.entry).map((p) => ({ id: p.id, slug: p.slug, name: p.name, deleted_date: p.deleted_date })), []];
    case SQL.FORWARDS_FROM:
      return [rows.filter((row) => row.deleted_date === null && row.id !== r.id && lower(row.from_path) === lower(r.target)).map((row) => ({ id: row.id, to_path: row.to_path, to_slug: row.to_page_id === null || !pageById(row.to_page_id) ? null : pageById(row.to_page_id).slug })), []];
    case SQL.FORWARDS_TO: {
      // What the LIKE patterns mean: the same address, or it followed by ? or #, in any case.
      const from = lower(r.from);
      const hit = rows.filter((row) => row.deleted_date === null && row.id !== r.id && row.to_path !== null && [from, `${from}?`, `${from}#`].some((start, i) => (i === 0 ? lower(row.to_path) === start : lower(row.to_path).startsWith(start))));
      return [hit.slice(0, 1).map((row) => ({ id: row.id, from_path: row.from_path })), []];
    }
    case SQL.INSERT:
      if (rows.some((row) => lower(row.from_path) === lower(r.from))) {
        const error = new Error("Duplicate entry for key 'dtm_page_redirect.uq_page_redirect_from'");
        error.name = "SequelizeUniqueConstraintError";
        throw error;
      }
      nextId += 1;
      rows.push({ id: nextId, from_path: r.from, to_page_id: r.page, to_path: r.path, status_code: r.status, created_from: "manual", created_by: r.by, created_date: r.now, deleted_date: null });
      return [nextId, 1];
    case SQL.UPDATE: {
      const row = rows.find((x) => x.id === r.id);
      if (!row) return [{ affectedRows: 0 }, { affectedRows: 0 }];
      Object.assign(row, { from_path: r.from, to_page_id: r.page, to_path: r.path, status_code: r.status });
      return [{ affectedRows: 1 }, { affectedRows: 1 }];
    }
    case SQL.BIN: {
      const row = rows.find((x) => x.id === r.id && x.deleted_date === null);
      if (row) row.deleted_date = r.now;
      return [{ affectedRows: row ? 1 : 0 }, { affectedRows: row ? 1 : 0 }];
    }
    case SQL.RESTORE: {
      const row = rows.find((x) => x.id === r.id && x.deleted_date !== null);
      if (row) row.deleted_date = null;
      return [{ affectedRows: row ? 1 : 0 }, { affectedRows: row ? 1 : 0 }];
    }
    default:
      if (/^SELECT COUNT\(\*\) AS total FROM dtm_page_redirect r /.test(sql)) {
        listCalls.push({ sql, r });
        return [[{ total: rows.length }], []];
      }
      if (/^SELECT r\.id, r\.from_path, .* FROM dtm_page_redirect r /.test(sql)) {
        listCalls.push({ sql, r });
        return [rows.map(joined), []];
      }
      throw new Error(`unexpected SQL: ${String(sql).slice(0, 120)}`);
  }
}

beforeEach(() => {
  pages = [
    { id: 10, kind: "page", parent_id: null, entry_key: "dog-parks", name: "Dog parks", slug: "dog-parks", deleted_date: null },
    { id: 20, kind: "page", parent_id: null, entry_key: "home", name: "Home", slug: "", deleted_date: null },
    { id: 30, kind: "page", parent_id: null, entry_key: "old-offer", name: "Old offer", slug: "old-offer", deleted_date: "2026-12-01 09:00:00" },
    { id: 31, kind: "revision", parent_id: 10, entry_key: "dog-parks", name: "Dog parks", slug: "dog-parks", deleted_date: null },
    { id: 40, kind: "shared_part", parent_id: null, entry_key: "site_header", name: "Header", slug: "", deleted_date: null },
  ];
  rows = [];
  nextId = 0;
  logged = [];
  lockFree = true;
  lockCalls = [];
  listCalls = [];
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

/** A stored redirect, as the table would hold it. */
const seed = (values) => {
  nextId += 1;
  const row = { id: nextId, from_path: "/x", to_page_id: null, to_path: null, status_code: 301, created_from: "manual", created_by: 1, created_date: "2026-12-09 10:00:00", deleted_date: null, ...values };
  rows.push(row);
  return row;
};
const add = (input) => redirects.add({ status_code: 301, ...input }, ADMIN, at);
const outcome = (answer) => ({ code: answer.code, type: answer.type, message: answer.message, field: answer.data && answer.data.field });

// ---------------------------------------------------------------- 1. adding

test("P2.1e: a redirect to a page is stored exactly, made by the admin on the Sydney clock, answered as stored and logged", async () => {
  const made = await add({ from_path: "/Old_Page.php", to_page: "dog-parks" });
  assert.deepEqual({ code: made.code, status: made.status, type: made.type, message: made.message }, { code: 200, status: "1", type: "builder_redirect", message: "Redirect added. Visitors to /Old_Page.php now go to /dog-parks." });
  assert.deepEqual(rows, [{ id: 1, from_path: "/Old_Page.php", to_page_id: 10, to_path: null, status_code: 301, created_from: "manual", created_by: 1, created_date: SYDNEY_NOW, deleted_date: null }]);
  assert.deepEqual(made.data, {
    id: 1,
    from_path: "/Old_Page.php",
    to: { type: "page", key: "dog-parks", name: "Dog parks", address: "/dog-parks", in_bin: false },
    status_code: 301,
    created_from: "manual",
    created_by: 1,
    created_date: SYDNEY_NOW,
    in_bin: false,
    deleted_date: null,
  });
  assert.deepEqual(lockCalls, ["builder_redirects"]);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].logType, "Builder redirect added");
  assert.equal(logged[0].description, "Redirect #1 /Old_Page.php -> /dog-parks (301): added by admin 1");
  assert.deepEqual(logged[0].newData, { redirect: 1, from_path: "/Old_Page.php", to: "/dog-parks", to_page: "dog-parks", status_code: 301 });
  assert.equal(logged[0].oldData ?? null, null);
});

test("P2.1e: a redirect to a site address (with its query) or to an https link is stored as written; 302 is kept", async () => {
  const one = await add({ from_path: "/waiver", to_path: "/find-a-space?suburb=bondi#map", status_code: 302 });
  assert.equal(one.code, 200);
  assert.deepEqual(one.data.to, { type: "address", address: "/find-a-space?suburb=bondi#map" });
  assert.equal(one.data.status_code, 302);
  const two = await add({ from_path: "/press", to_path: "https://news.example.com/sniffspace" });
  assert.equal(two.code, 200);
  assert.deepEqual(rows.map((row) => [row.from_path, row.to_page_id, row.to_path, row.status_code]), [
    ["/waiver", null, "/find-a-space?suburb=bondi#map", 302],
    ["/press", null, "https://news.example.com/sniffspace", 301],
  ]);
  const home = await add({ from_path: "/index.php", to_page: "home" });
  assert.deepEqual(home.data.to, { type: "page", key: "home", name: "Home", address: "/", in_bin: false });
});

// ---------------------------------------------------------------- 2. what is refused

test("P2.1e: what would never work, or would send a visitor twice or round for ever, is refused and nothing is written", async () => {
  const taken = seed({ from_path: "/taken", to_path: "/somewhere" });
  const binned = seed({ from_path: "/binned", to_path: "/somewhere", deleted_date: "2026-12-09 12:00:00" });
  const ab = seed({ from_path: "/a", to_path: "/b?x=1" }); // /a goes to /b
  const before = JSON.stringify(rows);
  const cases = [
    [{ from_path: "/TAKEN", to_path: "/x" }, 409, "redirect_taken", `This old address already forwards somewhere (redirect #${taken.id}). Change that one instead.`, "from_path"],
    [{ from_path: "/binned", to_path: "/x" }, 409, "redirect_in_bin", `This old address has a redirect in the bin (#${binned.id}). Restore that one and change it instead.`, "from_path"],
    [{ from_path: "/Dog-Parks/", to_path: "/x" }, 409, "address_is_page", "A page uses this address (Dog parks), and a page always comes first, so this redirect would never be used.", "from_path"],
    [{ from_path: "/old-offer", to_path: "/x" }, 409, "address_is_page", "A page uses this address (Old offer), and a page always comes first, so this redirect would never be used.", "from_path"],
    [{ from_path: "/same", to_path: "/SAME/?utm=1" }, 400, "validation", "A redirect can't go to its own address.", "to_path"],
    [{ from_path: "/gone", to_page: "nowhere" }, 400, "validation", "That page can't be found. Choose another page.", "to_page"],
    [{ from_path: "/gone", to_page: "old-offer" }, 400, "validation", "That page is in the bin. Restore it first, or choose another page.", "to_page"],
    [{ from_path: "/gone", to_page: "site_header" }, 400, "validation", "That page can't be found. Choose another page.", "to_page"],
    [{ from_path: "/c", to_path: "/a#top" }, 409, "redirect_chain", `That address already forwards to /b?x=1 (redirect #${ab.id}). Point this redirect straight there, so visitors are not sent twice.`, "to_path"],
    [{ from_path: "/B", to_path: "/d" }, 409, "redirect_chain", `Redirect #${ab.id} (/a) already forwards to this old address. Change that one first, so visitors are not sent twice.`, "from_path"],
    [{ from_path: "/b", to_path: "/a" }, 409, "redirect_chain", `That address already forwards to /b?x=1 (redirect #${ab.id}). Point this redirect straight there, so visitors are not sent twice.`, "to_path"],
  ];
  for (const [input, code, type, message, field] of cases) {
    assert.deepEqual(outcome(await add(input)), { code, type, message, field }, JSON.stringify(input));
  }
  assert.equal(JSON.stringify(rows), before, "nothing was written");
  assert.equal(logged.length, 0, "nothing was logged");
});

test("P2.1e: an old address that forwards on is looked up literally: % and _ in it are not wildcards", async () => {
  seed({ from_path: "/x", to_path: "/50Xoff" });
  const made = await add({ from_path: "/50%_off", to_path: "/deals" });
  assert.equal(made.code, 200, "a stored /50Xoff is not this old address");
  assert.deepEqual(redirects.forwardsToPatterns("/50%_off!"), { query: "/50!%!_off!!?%", fragment: "/50!%!_off!!#%" });
  assert.match(SQL.FORWARDS_TO, /LIKE :query ESCAPE '!'/);
  assert.match(SQL.FORWARDS_TO, /LIKE :fragment ESCAPE '!'/);
});

test("P2.1e: two saves at once wait for each other; when the lock is busy nothing is checked or written", async () => {
  lockFree = false;
  const busy = await add({ from_path: "/later", to_path: "/x" });
  assert.deepEqual({ code: busy.code, type: busy.type, message: busy.message }, { code: 409, type: "busy", message: "Someone else is changing redirects right now. Please try again in a moment." });
  assert.equal(rows.length, 0);
  seed({ from_path: "/held", to_path: "/x" });
  for (const answer of [await redirects.change(1, { from_path: "/held", to_path: "/y", status_code: 301 }, ADMIN, at), await redirects.bin(1, ADMIN, at), await redirects.restore(1, ADMIN, at)]) {
    assert.deepEqual({ code: answer.code, type: answer.type }, { code: 409, type: "busy" });
  }
  assert.deepEqual(rows[0], { id: 1, from_path: "/held", to_page_id: null, to_path: "/x", status_code: 301, created_from: "manual", created_by: 1, created_date: "2026-12-09 10:00:00", deleted_date: null });
  assert.equal(logged.length, 0);
});

test("P2.1e: an old address taken by another admin between the check and the save is answered as taken, not as a failure", async () => {
  const realBy = SQL.BY_FROM;
  const query = sequelize.query;
  // The other admin's row arrives after this save's check, as a race would have it.
  sequelize.query = async (sql, options = {}) => {
    const answer = runSql(sql, options.replacements || {});
    if (sql === realBy) seed({ from_path: "/raced", to_path: "/x" });
    return answer;
  };
  const raced = await add({ from_path: "/raced", to_path: "/y" });
  sequelize.query = query;
  assert.deepEqual({ code: raced.code, type: raced.type, field: raced.data.field }, { code: 409, type: "redirect_taken", field: "from_path" });
  assert.equal(rows.length, 1);
});

// ---------------------------------------------------------------- 3. the form of each field

const check = (schema, value) => {
  const { error } = schema.validate(value, { abortEarly: true, convert: true });
  return error ? { field: error.details[0].path.join("."), message: error.details[0].message } : null;
};

test("P2.1e: the old address is one sniff-node can match: one / at the start, up to 255 characters, no spaces, ? or #", () => {
  const ok = ["/Old_Page.php", "/a/b-c/", "/%7Euser", "/news;id=4", "/~tilde", "/x", `/${"a".repeat(253)}`, `/${"a".repeat(254)}`];
  for (const from_path of ok) assert.equal(check(v.redirect, { from_path, to_path: "/to" }), null, from_path);
  const FORM = "Write the old address as it comes after the website's name, starting with one /, for example /Old_Page.php (no spaces, ? or #).";
  const refused = [
    [undefined, "Enter the old address, starting with /."],
    ["", "Enter the old address, starting with /."],
    ["/", "That is the home page's address: a redirect needs another one."],
    ["old", FORM],
    ["//evil.example", FORM],
    ["/a b", FORM],
    ["/a?b=1", FORM],
    ["/a#b", FORM],
    ["/<script>", FORM],
    ['/"quoted"', FORM],
    ["/a\\b", FORM],
    ["/%zz", FORM],
    ["/tab\there", FORM],
    [`/${"a".repeat(255)}`, "The old address can be up to 255 characters."],
    [12, "Enter the old address, starting with /."],
  ];
  for (const [from_path, message] of refused) assert.deepEqual(check(v.redirect, { from_path, to_path: "/to" }), { field: "from_path", message }, String(from_path));
});

test("P2.1e: it goes to one page or to one address: a site address or an https link, up to 500 characters", () => {
  const ok = ["/to", "/", "/find-a-space?suburb=bondi&dogs=2#map", "https://news.example.com/a?b=c", `/${"a".repeat(498)}`, `/${"a".repeat(499)}`];
  for (const to_path of ok) assert.equal(check(v.redirect, { from_path: "/from", to_path }), null, to_path);
  const TO = "Write the address it goes to, starting with one /, or a full link starting with https://.";
  const refused = [
    ["to", TO],
    ["//evil.example/x", TO],
    ["http://news.example.com", TO],
    ["https://user:pw@news.example.com", TO],
    ["https://", TO],
    ["https://news.example.com/a b", TO],
    ["https://news.example.com/<x>", TO],
    ['https://news.example.com/"x"', TO],
    ["javascript:alert(1)", TO],
    ["/a b", TO],
    ["/<b>", TO],
    [`/${"a".repeat(500)}`, "The address it goes to can be up to 500 characters."],
  ];
  for (const [to_path, message] of refused) assert.deepEqual(check(v.redirect, { from_path: "/from", to_path }), { field: "to_path", message }, to_path);
  assert.equal(check(v.redirect, { from_path: "/from", to_page: "dog-parks" }), null);
  assert.deepEqual(check(v.redirect, { from_path: "/from", to_page: "Dog Parks" }), { field: "to_page", message: "Choose a page." });
  assert.deepEqual(check(v.redirect, { from_path: "/from" }), { field: "", message: "Choose where it goes: a page or an address." });
  assert.deepEqual(check(v.redirect, { from_path: "/from", to_page: "dog-parks", to_path: "/to" }), { field: "", message: "Choose where it goes: a page or an address, not both." });
});

test("P2.1e: 301 or 302 only (301 when not said), and no field the form does not have", () => {
  assert.equal(v.redirect.validate({ from_path: "/f", to_path: "/t" }).value.status_code, 301);
  assert.equal(check(v.redirect, { from_path: "/f", to_path: "/t", status_code: 302 }), null);
  assert.equal(check(v.redirect, { from_path: "/f", to_path: "/t", status_code: "302" }), null);
  for (const status_code of [300, 307, 308, 404, "abc", null]) {
    assert.deepEqual(check(v.redirect, { from_path: "/f", to_path: "/t", status_code }), { field: "status_code", message: "Choose 301 (moved for good) or 302 (moved for now)." }, String(status_code));
  }
  for (const extra of ["created_from", "created_by", "created_date", "deleted_date", "to_page_id", "id"]) {
    assert.deepEqual(check(v.redirect, { from_path: "/f", to_path: "/t", [extra]: "x" }), { field: extra, message: `"${extra}" is not allowed` }, extra);
  }
  assert.equal(check(v.redirectParams, { id: "12" }), null);
  for (const id of ["0", "-1", "1.5", "abc", "9007199254740992"]) assert.deepEqual(check(v.redirectParams, { id }), { field: "id", message: "That redirect can't be found." }, id);
});

// ---------------------------------------------------------------- 4. changing, binning, restoring

test("P2.1e: a change keeps who made it and when; its own old address is not 'taken'; it is logged with what it was", async () => {
  const row = seed({ from_path: "/keep", to_path: "/first", created_by: 7, created_from: "imported" });
  const changed = await redirects.change(row.id, { from_path: "/keep", to_page: "dog-parks", status_code: 302 }, ADMIN, at);
  assert.deepEqual({ code: changed.code, type: changed.type, message: changed.message }, { code: 200, type: "builder_redirect", message: "Redirect saved. Visitors to /keep now go to /dog-parks." });
  assert.deepEqual(rows[0], { id: row.id, from_path: "/keep", to_page_id: 10, to_path: null, status_code: 302, created_from: "imported", created_by: 7, created_date: "2026-12-09 10:00:00", deleted_date: null });
  assert.equal(logged[0].logType, "Builder redirect changed");
  assert.deepEqual(logged[0].oldData, { redirect: row.id, from_path: "/keep", to: "/first", to_page: null, status_code: 301 });
  assert.deepEqual(logged[0].newData, { redirect: row.id, from_path: "/keep", to: "/dog-parks", to_page: "dog-parks", status_code: 302 });
  const moved = await redirects.change(row.id, { from_path: "/Keep2", to_path: "/second", status_code: 301 }, ADMIN, at);
  assert.equal(moved.code, 200);
  assert.equal(rows[0].from_path, "/Keep2");
});

test("P2.1e: a change gets every check, a redirect in the bin is restored before it is changed, and a missing one is 404", async () => {
  const one = seed({ from_path: "/one", to_path: "/x" });
  const two = seed({ from_path: "/two", to_path: "/one" }); // two goes to one
  const binned = seed({ from_path: "/binned", to_path: "/x", deleted_date: "2026-12-09 12:00:00" });
  const before = JSON.stringify(rows);
  const cases = [
    [one.id, { from_path: "/two", to_path: "/x" }, 409, "redirect_taken"],
    [one.id, { from_path: "/one", to_path: "/two" }, 409, "redirect_chain"],
    [one.id, { from_path: "/one", to_path: "/one" }, 400, "validation"],
    [two.id, { from_path: "/two", to_path: "/x" }, 200, "builder_redirect"],
  ];
  for (const [id, input, code, type] of cases.slice(0, 3)) {
    const answer = await redirects.change(id, { status_code: 301, ...input }, ADMIN, at);
    assert.deepEqual({ code: answer.code, type: answer.type }, { code, type }, JSON.stringify(input));
  }
  // one -> x; changing one's old address would leave two pointing at it: two must be changed first.
  const orphaning = await redirects.change(one.id, { from_path: "/one", to_path: "/y", status_code: 301 }, ADMIN, at);
  assert.equal(orphaning.code, 409, "two already forwards to /one, so /one can't forward on");
  assert.equal(orphaning.type, "redirect_chain");
  assert.equal(JSON.stringify(rows), before, "nothing was written");
  const inBin = await redirects.change(binned.id, { from_path: "/binned", to_path: "/y", status_code: 301 }, ADMIN, at);
  assert.deepEqual({ code: inBin.code, type: inBin.type, message: inBin.message }, { code: 409, type: "in_bin", message: "This redirect is in the bin. Restore it first, then change it." });
  const missing = await redirects.change(99, { from_path: "/z", to_path: "/y", status_code: 301 }, ADMIN, at);
  assert.deepEqual({ code: missing.code, type: missing.type, message: missing.message }, { code: 404, type: "not_found", message: "That redirect can't be found." });
  const [id, input, code, type] = cases[3];
  const fixed = await redirects.change(id, { status_code: 301, ...input }, ADMIN, at);
  assert.deepEqual({ code: fixed.code, type: fixed.type }, { code, type });
});

test("P2.1e: the bin keeps the old address reserved; binning or restoring twice changes nothing; each is logged once", async () => {
  const row = seed({ from_path: "/seasonal", to_path: "/x" });
  const binned = await redirects.bin(row.id, ADMIN, at);
  assert.deepEqual({ code: binned.code, type: binned.type, message: binned.message, in_bin: binned.data.in_bin, deleted: binned.data.deleted_date }, { code: 200, type: "builder_redirect", message: "Redirect moved to the bin. Its old address stays reserved until it is restored.", in_bin: true, deleted: SYDNEY_NOW });
  assert.equal(rows[0].deleted_date, SYDNEY_NOW);
  const again = await redirects.bin(row.id, ADMIN, { now: new Date("2026-12-10T05:00:00Z") });
  assert.deepEqual({ code: again.code, message: again.message }, { code: 200, message: "This redirect is already in the bin." });
  assert.equal(rows[0].deleted_date, SYDNEY_NOW, "the first moment is kept");
  assert.equal((await add({ from_path: "/seasonal", to_path: "/y" })).type, "redirect_in_bin");
  const restored = await redirects.restore(row.id, ADMIN, at);
  assert.deepEqual({ code: restored.code, message: restored.message, in_bin: restored.data.in_bin }, { code: 200, message: "Redirect restored. Visitors to /seasonal now go to /x.", in_bin: false });
  const twice = await redirects.restore(row.id, ADMIN, at);
  assert.deepEqual({ code: twice.code, message: twice.message }, { code: 200, message: "This redirect is already in use." });
  assert.deepEqual(logged.map((entry) => entry.logType), ["Builder redirect moved to the bin", "Builder redirect restored"]);
  for (const answer of [await redirects.bin(99, ADMIN, at), await redirects.restore(99, ADMIN, at), await redirects.one(99)]) {
    assert.deepEqual({ code: answer.code, type: answer.type }, { code: 404, type: "not_found" });
  }
});

test("P2.1e: a restore checks again what changed while it was in the bin", async () => {
  const later = seed({ from_path: "/dog-parks", to_path: "/x", deleted_date: "2026-12-09 12:00:00" }); // a page took the address since
  const chained = seed({ from_path: "/p", to_path: "/q", deleted_date: "2026-12-09 12:00:00" });
  seed({ from_path: "/q", to_path: "/r" }); // /q forwards on now
  const toBinnedPage = seed({ from_path: "/s", to_page_id: 30, deleted_date: "2026-12-09 12:00:00" });
  const before = JSON.stringify(rows);
  assert.equal((await redirects.restore(later.id, ADMIN, at)).type, "address_is_page");
  assert.equal((await redirects.restore(chained.id, ADMIN, at)).type, "redirect_chain");
  const page = await redirects.restore(toBinnedPage.id, ADMIN, at);
  assert.deepEqual({ code: page.code, message: page.message }, { code: 400, message: "That page is in the bin. Restore it first, or choose another page." });
  assert.equal(JSON.stringify(rows), before);
  assert.equal(logged.length, 0);
});

test("P2.1e: a restore of a redirect whose page is gone is refused; one already in use is answered as it is, never checked again", async () => {
  const gone = seed({ from_path: "/gone", to_page_id: 777, deleted_date: "2026-12-09 12:00:00" });
  const answer = await redirects.restore(gone.id, ADMIN, at);
  assert.deepEqual(outcome(answer), { code: 400, type: "validation", message: "That page can't be found. Choose another page.", field: "to_page" });
  assert.equal(rows[0].deleted_date, "2026-12-09 12:00:00");
  // Two imported redirects already in use make a chain; restoring the first one (already in use) changes and checks nothing.
  const first = seed({ from_path: "/m", to_path: "/n", created_from: "imported" });
  seed({ from_path: "/n", to_path: "/o", created_from: "imported" });
  const inUse = await redirects.restore(first.id, ADMIN, at);
  assert.deepEqual({ code: inUse.code, message: inUse.message }, { code: 200, message: "This redirect is already in use." });
  assert.equal(logged.length, 0);
});

test("P2.1e: one redirect reads whole, a page that is gone is said so, and nothing about other pages is read", async () => {
  seed({ from_path: "/a", to_page_id: 10 });
  seed({ from_path: "/b", to_page_id: 30 });
  seed({ from_path: "/c", to_page_id: 777 });
  seed({ from_path: "/d", to_path: "https://news.example.com/x", deleted_date: "2026-12-09 12:00:00" });
  assert.deepEqual((await redirects.one(1)).data.to, { type: "page", key: "dog-parks", name: "Dog parks", address: "/dog-parks", in_bin: false });
  assert.deepEqual((await redirects.one(2)).data.to, { type: "page", key: "old-offer", name: "Old offer", address: "/old-offer", in_bin: true });
  assert.deepEqual((await redirects.one(3)).data.to, { type: "page", key: null, name: null, address: null, in_bin: false, missing: true });
  const four = (await redirects.one(4)).data;
  assert.deepEqual({ to: four.to, in_bin: four.in_bin, deleted_date: four.deleted_date }, { to: { type: "address", address: "https://news.example.com/x" }, in_bin: true, deleted_date: "2026-12-09 12:00:00" });
});

// ---------------------------------------------------------------- 6. the list

test("P2.1e: the list is in the bin or in use as asked, newest first by default, through the list key, ending on the id", () => {
  const built = redirects.listQuery({}, { sort: "created_date", order: "desc", perPage: 25, offset: 0 });
  assert.equal(built.sql, `${SQL.LIST_SELECT} WHERE r.deleted_date IS NULL ORDER BY r.created_date DESC, r.id DESC LIMIT :limit OFFSET :offset`);
  assert.equal(built.countSql, `${SQL.LIST_COUNT} WHERE r.deleted_date IS NULL`);
  assert.deepEqual(built.replacements, { limit: 25, offset: 0 });
  assert.match(redirects.listQuery({ state: "bin" }, { sort: "id", order: "asc", perPage: 10, offset: 20 }).sql, / WHERE r\.deleted_date IS NOT NULL ORDER BY r\.id ASC LIMIT :limit OFFSET :offset$/);
  assert.doesNotMatch(redirects.listQuery({ state: "all" }, { sort: "id", order: "asc", perPage: 10, offset: 0 }).sql, /WHERE/);
});

test("P2.1e: every column sorts on the server, both ways, ending on the id; a target that is gone sorts last both ways", () => {
  const orders = {
    id: ["r.id ASC", "r.id DESC"],
    from_path: ["r.from_path ASC, r.id ASC", "r.from_path DESC, r.id DESC"],
    to: ["(COALESCE(CONCAT('/', p.slug), r.to_path) IS NULL) ASC, COALESCE(CONCAT('/', p.slug), r.to_path) ASC, r.id ASC", "(COALESCE(CONCAT('/', p.slug), r.to_path) IS NULL) ASC, COALESCE(CONCAT('/', p.slug), r.to_path) DESC, r.id DESC"],
    status_code: ["r.status_code ASC, r.id ASC", "r.status_code DESC, r.id DESC"],
    created_from: ["r.created_from ASC, r.id ASC", "r.created_from DESC, r.id DESC"],
    created_date: ["r.created_date ASC, r.id ASC", "r.created_date DESC, r.id DESC"],
  };
  assert.deepEqual(Object.keys(redirects.SORTS), Object.keys(orders));
  for (const [sort, [asc, desc]] of Object.entries(orders)) {
    assert.ok(redirects.listQuery({ state: "all" }, { sort, order: "asc", perPage: 10, offset: 0 }).sql.endsWith(` ORDER BY ${asc} LIMIT :limit OFFSET :offset`), `${sort} asc`);
    assert.ok(redirects.listQuery({ state: "all" }, { sort, order: "desc", perPage: 10, offset: 0 }).sql.endsWith(` ORDER BY ${desc} LIMIT :limit OFFSET :offset`), `${sort} desc`);
  }
});

test("P2.1e: filters combine, and a search is bound and literal: % and _ are not wildcards", () => {
  const built = redirects.listQuery({ state: "active", status_code: 302, created_from: "imported", search: "50%_off" }, { sort: "id", order: "desc", perPage: 25, offset: 0 });
  assert.match(built.sql, / WHERE r\.deleted_date IS NULL AND r\.status_code = :status AND r\.created_from = :madeBy AND \(r\.from_path LIKE :search OR r\.to_path LIKE :search OR p\.name LIKE :search OR p\.slug LIKE :search\) ORDER BY /);
  assert.equal(built.countSql, `${SQL.LIST_COUNT} WHERE r.deleted_date IS NULL AND r.status_code = :status AND r.created_from = :madeBy AND (r.from_path LIKE :search OR r.to_path LIKE :search OR p.name LIKE :search OR p.slug LIKE :search)`);
  assert.deepEqual(built.replacements, { status: 302, madeBy: "imported", search: "%50\\%\\_off%", limit: 25, offset: 0 });
  assert.equal(built.sql.includes("50%"), false, "the search text is never in the SQL");
  assert.equal(redirects.listQuery({ search: "" }, { sort: "id", order: "asc", perPage: 10, offset: 0 }).sql.includes("LIKE"), false);
});

test("P2.1e: the list query accepts its own sorts and filters only, and tells what is wrong", () => {
  const q = (query) => check(v.redirectList, query);
  assert.equal(q({ page: "2", per_page: "50", sort: "to", order: "asc", state: "bin", status_code: "302", created_from: "automatic", search: "old" }), null);
  assert.deepEqual(q({ sort: "deleted_date" }), { field: "sort", message: "Sort must be one of id, from_path, to, status_code, created_from, created_date." });
  assert.deepEqual(q({ state: "gone" }), { field: "state", message: "Show the redirects in use, in the bin or all." });
  assert.deepEqual(q({ status_code: "307" }), { field: "status_code", message: "Choose 301 or 302." });
  assert.deepEqual(q({ created_from: "robot" }), { field: "created_from", message: "Choose manual, automatic or imported." });
  assert.deepEqual(q({ other: "1" }), { field: "other", message: '"other" is not allowed' });
});

test("P2.1e: the list answers its rows and the whole count from the server, with the paging facts", async () => {
  seed({ from_path: "/a", to_page_id: 10 });
  seed({ from_path: "/b", to_path: "/c" });
  const listed = await redirects.list({ state: "active" }, { page: 1, perPage: 25, offset: 0, limit: 25, sort: "created_date", order: "desc" });
  assert.deepEqual({ total: listed.total, page: listed.page, perPage: listed.perPage, count: listed.rows.length }, { total: 2, page: 1, perPage: 25, count: 2 });
  assert.deepEqual(listed.rows[0].to, { type: "page", key: "dog-parks", name: "Dog parks", address: "/dog-parks", in_bin: false });
  assert.equal(listCalls.length, 2, "one page of rows and one count");
});

// ---------------------------------------------------------------- 7. the routes

test("P2.1e: the fixed reads and writes each go through a key and name only what they need", () => {
  assert.match(SQL.BY_FROM, /WHERE from_path = :from$/);
  assert.match(SQL.PAGE_AT, /WHERE page_address = :address$/);
  assert.match(SQL.TARGET_PAGE, /WHERE main_entry = :entry$/);
  assert.match(SQL.BY_ID, /WHERE r\.id = :id$/);
  assert.match(SQL.INSERT, /VALUES \(:from, :page, :path, :status, 'manual', :by, :now\)$/);
  assert.match(SQL.UPDATE, /WHERE id = :id$/);
  assert.match(SQL.BIN, /WHERE id = :id AND deleted_date IS NULL$/);
  assert.match(SQL.RESTORE, /WHERE id = :id AND deleted_date IS NOT NULL$/);
  for (const [name, sql] of Object.entries(SQL)) assert.doesNotMatch(sql, /\bcontent\b/, `${name} never reads a page's content`);
  // Only a page's main row is joined as a target: a version row, a header or a component never reads as the page.
  for (const name of ["BY_ID", "LIST_SELECT", "LIST_COUNT", "FORWARDS_FROM"]) assert.ok(SQL[name].includes("LEFT JOIN dtm_page p ON p.id = r.to_page_id AND p.kind = 'page' AND p.parent_id IS NULL"), name);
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
  ["get", "/redirects", "builder.view"],
  ["get", "/redirects/:id", "builder.view"],
  ["post", "/redirects", "builder.publish"],
  ["put", "/redirects/:id", "builder.publish"],
  ["post", "/redirects/:id/bin", "builder.publish"],
  ["post", "/redirects/:id/restore", "builder.publish"],
];

test("P2.1e: reading needs builder.view and every change builder.publish, because a redirect is live as soon as it is saved", () => {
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
  assert.ok(index("/redirects/:id/restore") < index("/:kind/:key/restore"), "a redirect restore is never read as a page restore");
});

test("P2.1e: signed out is 401 and a role without the page builder 403, on every redirect route", async () => {
  await withAdmins(async () => {
    const other = await signedIn(5);
    for (const [method, path] of ROUTES) {
      const url = `/api/builder${path.replace(":id", "1")}`;
      assert.equal((await request(app)[method](url)).status, 401, `${method} ${url}`);
      const refused = await other[method](url);
      assert.deepEqual({ status: refused.status, type: refused.body.type }, { status: 403, type: "permission" }, `${method} ${url}`);
    }
  });
  assert.equal(rows.length, 0);
});

test("P2.1e: an administrator adds, lists, reads, changes, bins and restores a redirect through the routes", async () => {
  await withAdmins(async () => {
    const admin = await signedIn(1);
    const made = await admin.post("/api/builder/redirects").send({ from_path: "/Old_Page.php", to_page: "dog-parks" });
    assert.deepEqual({ status: made.status, success: made.body.success, type: made.body.type, id: made.body.data.id }, { status: 200, success: "1", type: "builder_redirect", id: 1 });
    const refused = await admin.post("/api/builder/redirects").send({ from_path: "/x y", to_path: "/t" });
    assert.deepEqual({ status: refused.status, success: refused.body.success, type: refused.body.type, field: refused.body.data.field }, { status: 400, success: "0", type: "validation", field: "from_path" });
    const listed = await admin.get("/api/builder/redirects?sort=from_path&order=asc&per_page=10");
    assert.deepEqual({ status: listed.status, type: listed.body.type, total: listed.body.data.total, page: listed.body.data.page, per_page: listed.body.data.per_page, rows: listed.body.data.rows.length }, { status: 200, type: "builder_redirects", total: 1, page: 1, per_page: 10, rows: 1 });
    assert.ok(listed.body.data.pagination, "the paging facts every list has");
    assert.match(listCalls[0].sql, / ORDER BY r\.from_path ASC, r\.id ASC LIMIT :limit OFFSET :offset$/);
    assert.equal((await admin.get("/api/builder/redirects/1")).body.data.from_path, "/Old_Page.php");
    assert.equal((await admin.get("/api/builder/redirects/abc")).status, 400);
    const changed = await admin.put("/api/builder/redirects/1").send({ from_path: "/Old_Page.php", to_path: "/find-a-space", status_code: 302 });
    assert.deepEqual({ status: changed.status, to: changed.body.data.to.address, code: changed.body.data.status_code }, { status: 200, to: "/find-a-space", code: 302 });
    assert.equal((await admin.post("/api/builder/redirects/1/bin")).body.data.in_bin, true);
    assert.equal((await admin.post("/api/builder/redirects/1/restore")).body.data.in_bin, false);
    assert.equal((await admin.post("/api/builder/redirects/1/restore").send({ extra: 1 })).status, 400);
    // Signing in writes its own "Login success" line; only the redirect lines are counted here.
    assert.deepEqual(logged.map((entry) => entry.logType).filter((type) => type.startsWith("Builder redirect")), ["Builder redirect added", "Builder redirect changed", "Builder redirect moved to the bin", "Builder redirect restored"]);
  });
});
