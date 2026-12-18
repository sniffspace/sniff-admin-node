const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const request = require("supertest");
const routes = require("../src/modules/pages/pages.routes");
const { sequelize } = require("../src/bootstrap/database");
const session = require("../src/modules/auth/auth.session");
const log = require("../src/helpers/log.helper");
const app = express().use(express.json()).use("/api/pages", routes);
const path = "/api/pages/brochure/items";
const form = { title: "A guest's day", download_url: "https://files.example.org/Day.PDF", image: "https://files.example.org/Day.webp", file_size: "0.59" };
let rows, permissions, writes, activity, calls, concurrent, readFailure;

beforeEach(t => {
  permissions = ["pages.view", "pages.edit"];
  activity = []; calls = []; writes = [];
  concurrent = false; readFailure = false;
  rows = [{ id: 6, name: "Existing", file_name: "old.pdf", thumbimage: "old.png", size: 1048576, no_of_downloads: "43" }];
  t.mock.method(session, "resolveSession", async () => ({ ok: true, admin: { id: 13, permissions }, user: { id: 13 } }));
  t.mock.method(log, "writeActivity", async entry => { activity.push(entry); });
  t.mock.method(sequelize, "query", async (sql, { replacements: v }) => {
    calls.push(sql);
    if (/^SELECT/.test(sql)) {
      if (readFailure) throw Error("offline");
      return rows.filter(row => !v?.id || row.id === v.id).map(row => ({ ...row, size_text: String(row.size) }));
    }
    writes.push(v);
    if (rows.some(row => row.file_name === v.pdf && row.id !== v.id)) return [0, 0];
    const values = { name: v.title, file_name: v.pdf, thumbimage: v.image, size: v.bytes };
    if (/^INSERT/.test(sql)) {
      rows.push({ id: 7, ...values, no_of_downloads: "0" });
      return [7, 1];
    }
    const row = rows.find(item => item.id === v.id);
    if (concurrent || row.name !== v.previousName) return [null, 0];
    Object.assign(row, values);
    return [null, 1];
  });
});

/**
 * Exercises the actual Express permissions and validation with an isolated session.
 * @param {object} [body] - New or revised brochure.
 * @param {number} [id] - Target row for updates.
 * @returns {object} Local Supertest request.
 */
function call(body, id) {
  const req = id !== undefined ? request(app).put(path + "/" + id) : body ? request(app).post(path) : request(app).get(path);
  return req.set("Authorization", "Bearer synthetic").send(body);
}

test("reads the same documents in visitor order and keeps storage metadata private", async () => {
  const result = await call().expect(200);
  assert.equal(result.body.success, "1");
  const [row] = result.body.data.rows;
  assert.deepEqual({ ...row, revision: 0 }, { id: 6, title: "Existing", download_url: "old.pdf", image: "old.png", file_size: "1", revision: 0 });
  assert.match(row.revision, /^[a-f0-9]{64}$/);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /ORDER BY id/);
  assert.equal(writes.length, 0);
});

test("creates a PDF with bytes and reloads the same entry without logging the file", async () => {
  const result = await call(form).expect(200);
  assert.equal(result.body.data.id, 7);
  assert.equal(result.body.data.rows[1].title, form.title);
  assert.equal(rows[1].size, Math.round(0.59 * 1048576));
  assert.equal((await call()).body.data.rows[1].file_size, "0.59");
  assert.equal(activity.length, 1);
  assert.ok(!JSON.stringify(activity).includes(form.download_url));
  assert.ok(calls.every(sql => !sql.includes(form.title) && !sql.includes(form.download_url)));
  assert.match(calls.find(sql => sql.startsWith("INSERT")), /SELECT/);
  await call(form).expect(409);
  assert.equal(rows.length, 2);
});

test("edits an existing local file without resetting its counter and rejects stale changes", async () => {
  const { id, ...item } = (await call()).body.data.rows[0];
  const changed = await call({ ...item, title: "Café" }, id).expect(200);
  assert.equal(rows[0].name, "Café");
  assert.equal(rows[0].no_of_downloads, "43");
  assert.equal(rows[0].file_name, "old.pdf");
  assert.equal(activity.length, 1);
  assert.match(calls.find(sql => sql.startsWith("UPDATE")), /:previousName/);
  await call(item, id).expect(409);
  concurrent = true;
  const { revision } = changed.body.data.rows[0];
  await call({ ...form, revision }, id).expect(409);
  assert.equal(activity.length, 1);
  await call({ ...form, revision }, 123).expect(404);
});

test("rejects unauthorised access before storage and enforces revision and positive ID", async () => {
  await request(app).get(path).expect(401);
  permissions = [];
  await call().expect(403);
  permissions = ["pages.view"];
  await call(form).expect(403);
  await call(form, 6).expect(403);
  permissions.push("pages.edit");
  await call(form, 6).expect(400);
  await call(form, 0).expect(400);
  assert.equal(calls.length, 0);
});

test("validates address, size, storage limits and rejects unsupported fields", async () => {
  for (const change of [
    { title: "" }, { title: "a".repeat(256) }, { title: "Dog \u{1F415}" }, { title: "<tag>" },
    { download_url: "http://files.example.org/a.pdf" }, { download_url: "https://files.example.org/a.jpg" },
    { download_url: "https://name@example.org/a.pdf" }, { download_url: "a.pdf" },
    { download_url: "https://example.org/a.pdf?token=long" }, { image: "local.webp" },
    { image: "https://example.org/a.svg" }, { file_size: "1.231" }, { file_size: "0" },
    { file_size: "1000" }, { no_of_downloads: "12" },
  ]) await call({ ...form, ...change }).expect(400);
  assert.equal(writes.length, 0);
  for (const n of [254, 255]) {
    const url = "https://example.org/";
    await call({ ...form, title: "a".repeat(n), file_size: n === 255 ? "999.99" : "0.01",
      download_url: url + "a".repeat(n - url.length - 4) + ".pdf", image: "" }).expect(200);
  }
});

test("an unavailable catalogue cannot look like an empty shelf", async () => {
  readFailure = true;
  const res = await call().expect(503);
  assert.equal(res.body.success, "0");
  assert.ok(!JSON.stringify(res.body).includes("offline"));
});

test("the atomic create inserts once on an empty shelf and rejects a duplicate after the initial read", async t => {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE dtm_brochure (id INTEGER PRIMARY KEY, name TEXT, file_name TEXT, thumbimage TEXT, size REAL, created_date TEXT, no_of_downloads TEXT)");
  db.exec("CREATE TABLE dtm_configuration (id INTEGER PRIMARY KEY, config_key TEXT, config_value TEXT)");
  let race = false;
  sequelize.query.mock.mockImplementation(async (sql, { replacements }) => {
    if (sql.startsWith("SELECT")) return race ? [] : db.prepare(sql).all();
    const reply = db.prepare(sql).run({ ...replacements, created: "2026-12-16 12:00:00" });
    return [reply.lastInsertRowid, reply.changes];
  });
  await call(form).expect(200);
  race = true;
  await call(form).expect(409);
  const records = db.prepare("SELECT * FROM dtm_brochure").all();
  assert.equal(records.length, 1);
  assert.equal(records[0].no_of_downloads, "0");
  assert.equal(records[0].file_name, form.download_url);
});

test("a refresh problem after publication cannot invite a duplicate write", async () => {
  log.writeActivity.mock.mockImplementation(async () => { readFailure = true; });
  const result = await call(form).expect(200);
  assert.equal(result.body.data.id, 7);
  assert.equal(result.body.data.refresh_required, true);
  assert.equal(rows.length, 2);
});
