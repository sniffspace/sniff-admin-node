// Space logs (myAdmin's space_log page, owner 30 Nov 2026: "old myadmin ki tarah"): every space
// entry in the site log, newest first, filtered by space number, space name or day. The site log
// holds millions of rows, so it is never counted and every read carries a time limit. SQL is stubbed.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const { sequelize } = require("../src/bootstrap/database");
const fakeDb = require("./_fake-db");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 9, name: "Nothing", access_level: "admin", access_type: "selected" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const LOG = (o) => ({ id: 9001, user_id: 501, user_name: "Sarah", user_type: "Host", log_type: "Space Update", description: "Space <b>updated</b>", space_name: "Big Yard", job_id: 1099, changes_in_column: '["hourrate", "name"]', created_date: "2026-11-02 09:15:00", device: "iOS", ...o });

let db;
let sqls;
let logRows;
let slow;
const saved = {};
beforeEach(() => {
  authHelper.resetLockouts();
  sqls = [];
  slow = false;
  logRows = [LOG(), LOG({ id: 9000, job_id: 0, space_name: "", user_id: 0, user_name: "", changes_in_column: null, device: null })];
  saved.query = sequelize.query;
  sequelize.query = async (sql, options = {}) => {
    const text = String(sql).replace(/\s+/g, " ").trim();
    sqls.push({ sql: text, replacements: options.replacements || {} });
    if (text.includes("FROM dtm_log")) {
      if (slow) throw new Error("Query execution was interrupted, maximum statement execution time exceeded");
      return [logRows.slice(0, options.replacements.limit), []];
    }
    if (text.includes("FROM dtm_spaces")) return [[{ id: 565, space_id: 1099 }, { id: 1099, space_id: 7700 }], []];
    return [[], []];
  };
  saved.check = laravel.checkEmailPassword;
  db = fakeDb.install({ Roll: ROLES, ModuleAction: [], RollAction: [], User: [person(1, 1), person(4, 9)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  sequelize.query = saved.query;
  laravel.checkEmailPassword = saved.check;
});

const as = async (id) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  return { get: (url) => request(app).get(url).set("Authorization", `Bearer ${token}`) };
};
const logRead = () => sqls.filter((s) => s.sql.includes("FROM dtm_log")).at(-1);

test("rights: signed out 401; without spaces.view 403; the word logs never reads as a space id", async () => {
  assert.equal((await request(app).get("/api/spaces/logs")).status, 401);
  assert.equal((await (await as(4)).get("/api/spaces/logs")).status, 403);
  assert.equal((await (await as(1)).get("/api/spaces/logs")).status, 200);
});

test("the read: only space entries, newest first, one row more than the page, never counted, under a time limit", async () => {
  await (await as(1)).get("/api/spaces/logs?page=2&per_page=10");
  const read = logRead();
  assert.match(read.sql, /SELECT \/\*\+ MAX_EXECUTION_TIME\(\d+\) \*\/ id, user_id, user_name, user_type, log_type, description, space_name, job_id, changes_in_column, created_date, device FROM dtm_log WHERE log_type LIKE 'space%' ORDER BY id DESC LIMIT :limit OFFSET :offset$/);
  assert.equal(read.replacements.limit, 11);
  assert.equal(read.replacements.offset, 10);
  assert.ok(!sqls.some((s) => /COUNT\(/i.test(s.sql) && s.sql.includes("dtm_log")), "the site log is never counted");
});

test("a row: plain text, the space linked by its row id, an entry with no space or user still shown", async () => {
  const res = await (await as(1)).get("/api/spaces/logs");
  assert.deepEqual(res.body.data.rows[0], {
    id: 9001, when: "2026-11-02 09:15:00", kind: "Space Update", summary: "Space updated", changed: "hourrate, name", device: "iOS",
    who: { id: 501, name: "Sarah", role: "Host" }, space: { id: 565, number: 1099, name: "Big Yard" },
  });
  assert.deepEqual(res.body.data.rows[1].space, { id: null, number: null, name: "" });
  assert.deepEqual(res.body.data.rows[1].who, { id: null, name: "", role: "Host" });
  assert.equal(res.body.data.rows[1].changed, "");
  assert.match(sqls.find((s) => s.sql.includes("FROM dtm_spaces")).sql, /SELECT id, space_id FROM dtm_spaces WHERE space_id IN \(:numbers\)$/);
});

test("the app files a space as 300 + its row id: such an entry links to that space, and an old comma list of columns still reads", async () => {
  logRows = [LOG({ id: 9002, job_id: 3001099, changes_in_column: "hourrate,name" })];
  const res = await (await as(1)).get("/api/spaces/logs");
  assert.deepEqual(res.body.data.rows[0].space, { id: 1099, number: 3001099, name: "Big Yard" });
  assert.equal(res.body.data.rows[0].changed, "hourrate, name");
  assert.deepEqual(sqls.find((s) => s.sql.includes("FROM dtm_spaces")).replacements.ids, [1099]);
  assert.match(sqls.find((s) => s.sql.includes("FROM dtm_spaces")).sql, /WHERE space_id IN \(:numbers\) OR id IN \(:ids\)$/);
});

test("paging without a count: a further page is known from the extra row, and the total says 'at least'", async () => {
  logRows = Array.from({ length: 30 }, (_, i) => LOG({ id: 9100 - i }));
  let res = await (await as(1)).get("/api/spaces/logs?per_page=25");
  assert.equal(res.body.data.rows.length, 25);
  assert.equal(res.body.data.total_is_capped, true);
  assert.equal(res.body.data.total, 25);
  assert.equal(res.body.data.total_pages, 2);
  logRows = [LOG()];
  res = await (await as(1)).get("/api/spaces/logs?page=3&per_page=25");
  assert.equal(res.body.data.total_is_capped, false);
  assert.equal(res.body.data.total, 51);
  assert.equal(res.body.data.total_pages, 3);
});

test("filters: space number, space name (wildcards escaped, value bound) and one day as a range", async () => {
  await (await as(1)).get("/api/spaces/logs?space_no=1099&space_name=big%25_yard&date=2026-11-02");
  const read = logRead();
  /* A typed 1099 finds entries filed as 1099 (old site, admin) and as 3001099 (the app). */
  assert.match(read.sql, /WHERE log_type LIKE 'space%' AND job_id IN \(:spaceNo, :spaceRef\) AND space_name LIKE :name AND created_date >= :from AND created_date < :to ORDER BY/);
  assert.equal(read.replacements.spaceNo, 1099);
  assert.equal(read.replacements.spaceRef, 3001099);
  assert.equal(read.replacements.name, "%big\\%\\_yard%");
  assert.equal(read.replacements.from, "2026-11-02 00:00:00");
  assert.equal(read.replacements.to, "2026-11-03 00:00:00");
  await (await as(1)).get("/api/spaces/logs?date=2026-12-31");
  assert.equal(logRead().replacements.to, "2027-01-01 00:00:00", "the day after 31 December is next year");
});

test("a search the site log cannot finish in time answers with a plain notice, not an error", async () => {
  slow = true;
  const res = await (await as(1)).get("/api/spaces/logs?space_no=1099");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.rows, []);
  assert.match(res.body.data.notice, /too large to search/i);
});

test("the screen's standard table keys (sort, order, search) are accepted and ignored: the log is always newest first", async () => {
  const res = await (await as(1)).get("/api/spaces/logs?page=1&per_page=25&sort=id&order=asc&search=");
  assert.equal(res.status, 200, String(res.body.message));
  assert.match(logRead().sql, /ORDER BY id DESC LIMIT/);
});

test("validation: a bad space number, day, name or page size is refused in plain words", async () => {
  const admin = await as(1);
  for (const [url, words] of [
    ["/api/spaces/logs?space_no=abc", /space number must be a whole number/i],
    ["/api/spaces/logs?date=2026-02-30", /real date/i],
    ["/api/spaces/logs?space_name=%3Cb%3E", /can't contain < or >/i],
    ["/api/spaces/logs?per_page=7", /rows per page must be 10, 25, 50 or 100/i],
  ]) {
    const res = await admin.get(url);
    assert.equal(res.status, 400, url);
    assert.match(String(res.body.message), words, url);
  }
});
