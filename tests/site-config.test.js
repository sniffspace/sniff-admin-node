const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const express = require("express");
const router = require("../src/modules/site-config/site-config.routes");
const store = require("../src/modules/site-config/site-config.store");
const session = require("../src/modules/auth/auth.session");
const log = require("../src/helpers/log.helper");
const { sequelize } = require("../src/bootstrap/database");

const base = "/api/site-config";
const app = express().use(express.json()).use(base, router);
const sample = {
  site_name: "Our site", site_email: "help@example.test", site_phone: "0412345678", site_address: "Sydney",
  legal_contact_email: "legal@example.test", company_name: "Our company", company_abn: "12 345 678 901",
  company_address: "Example Street", facebook: "https://www.facebook.com/example", instagram: "", ticktok: "",
  youtube: "", android_store_url: "https://play.google.com/store/apps/details?id=com.example",
  ios_store_url: "https://apps.apple.com/au/app/example/id123", site_meta_title: "", meta_description: "", meta_keyword: "",
  space_photo_min_count: "6", space_photo_max_count: "20", space_max_dogs_min: "2",
};
let actor;
let rows;
let queries;
let audit;
let concurrent;

beforeEach(t => {
  actor = { id: 17, permissions: ["settings.view", "settings.edit"] };
  rows = Object.entries(sample).map(([config_key, config_value], id) => ({ id: id + 10, config_key, config_value }));
  queries = [];
  audit = [];
  concurrent = false;
  t.mock.method(session, "resolveSession", async () => ({ ok: true, admin: actor, user: { id: actor.id } }));
  t.mock.method(log, "writeActivity", async entry => { audit.push(entry); });
  t.mock.method(sequelize, "query", async (sql, { replacements: values }) => {
    queries.push({ sql, values });
    if (/^SELECT/.test(sql)) {
      assert.ok(Array.isArray(values.keys));
      return [rows.slice().sort((a, b) => b.id - a.id), null];
    }
    assert.match(sql, /^UPDATE dtm_configuration/);
    if (values.peerId) {
      assert.match(sql, /JOIN dtm_configuration/);
      assert.match(sql, /peer.id = :peerId AND peer.config_key = :peerKey/);
      assert.match(sql, /peer.config_value = :peerValue/);
      const peer = rows.find(item => item.id === values.peerId && item.config_key === values.peerKey);
      if (concurrent) peer.config_value = "7";
      if (peer.config_value !== values.peerValue) return [null, 0];
    } else {
      assert.match(sql, /SET config_value = :value/);
      assert.match(sql, /id = :id AND config_key = :key/);
    }
    assert.ok(sql.includes(":previous"));
    if (values.value) assert.ok(!sql.includes(values.value));
    const row = rows.find(item => item.id === values.id && item.config_key === values.key);
    if (concurrent) row.config_value = "Changed by another administrator";
    if (!row || row.config_value !== values.previous) return [null, 0];
    row.config_value = values.value;
    return [null, 1];
  });
});

/**
 * Uses the local app and a synthetic session to read or edit a setting.
 * @param {string} [key] - Setting to edit, or omit for the catalogue.
 * @param {object} [body] - Proposed update.
 * @returns {object} A Supertest request with no external connections.
 */
function call(key, body) {
  return (key ? request(app).put(base + "/" + key).send(body) : request(app).get(base))
    .set("Authorization", "Bearer local-config-test");
}

test("Config only returns allowlisted site fields from the latest matching rows in one bounded read", async () => {
  rows.push({ id: 99, config_key: "site_name", config_value: "New name" });
  for (const key of ["apikey", "enquiry_emails", "admin.columns.enabled", "google_analytic_code", "service_fee", "newsletter_signup_double_opt_in"]) {
    rows.push({ id: 100, config_key: key, config_value: "never-publish" });
  }
  const result = await call().expect(200);
  assert.equal(result.body.success, "1");
  const { rows: settings } = result.body.data;
  assert.deepEqual(settings.map(field => field.key).sort(), Object.keys(sample).sort());
  assert.equal(settings.find(field => field.key === "site_name").value, "New name");
  assert.equal(settings.find(field => field.key === "ticktok").label, "TikTok");
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /config_key IN \(:keys\).*ORDER BY id DESC/);
  assert.deepEqual([...queries[0].values.keys].sort(), Object.keys(sample).sort());
  assert.ok(!JSON.stringify(result.body).includes("never-publish"));
});

test("the settings list and changes require the correct session permissions before any database access", async () => {
  await request(app).get(base).expect(401);
  actor.permissions = [];
  await call().expect(403);
  actor.permissions = ["settings.view"];
  await call("site_name", {}).expect(403);
  actor.permissions = ["settings.edit"];
  await call("site_name", {}).expect(403);
  assert.equal(queries.length, 0);
  actor.permissions = ["settings.view"];
  await call().expect(200);
});

test("saving updates exactly one setting, gives a new revision and logs only the field name", async () => {
  const before = (await call().expect(200)).body.data.rows.find(row => row.key === "site_name");
  const value = "  Rémy's Test & Co  ";
  const result = await call("site_name", { value, revision: before.revision }).expect(200);
  const saved = result.body.data.setting;
  assert.equal(saved.value, value.trim());
  assert.notEqual(saved.revision, before.revision);
  assert.equal(rows[0].config_value, saved.value);
  assert.equal(rows[1].config_value, sample.site_email);
  assert.equal(audit.length, 1);
  assert.ok(!JSON.stringify(audit).includes("Rémy"));
  await call("site_name", { value: saved.value, revision: saved.revision }).expect(200);
  assert.equal(queries.filter(q => /^UPDATE/.test(q.sql)).length, 1);
  await call("site_name", { value: "Older draft", revision: before.revision }).expect(409);
  assert.equal(rows[0].config_value, saved.value);
});

test("the conditional update protects against another save after the read", async () => {
  const { revision } = (await call().expect(200)).body.data.rows.find(row => row.key === "site_name");
  concurrent = true;
  await call("site_name", { revision, value: "Unsaved draft" }).expect(409);
  assert.equal(rows[0].config_value, "Changed by another administrator");
  assert.equal(audit.length, 0);
});

test("saving an unchanged value is successful without an audit entry or write", async () => {
  const { revision } = (await call().expect(200)).body.data.rows.find(row => row.key === "site_name");
  const saved = await call("site_name", { revision, value: "  " + sample.site_name + "  " }).expect(200);
  assert.equal(saved.body.data.setting.revision, revision);
  assert.equal(queries.filter(query => /^UPDATE/.test(query.sql)).length, 0);
  assert.equal(audit.length, 0);
});

test("unsupported fields, invalid revisions and invalid public settings are refused before a write", async () => {
  const revision = "a".repeat(64);
  for (const [key, value] of [
    ["apikey", "unknown"], ["site_name", null], ["site_name", " "], ["site_name", "<script>"],
    ["site_name", "a".repeat(101)], ["site_email", "not an address"], ["site_phone", "1234"],
    ["site_phone", "12345678901"], ["company_abn", "1234"], ["site_address", "b".repeat(101)],
    ["meta_description", "c".repeat(151)], ["facebook", "javascript:void(0)"],
    ["youtube", "https://youtube.com.example.test/video"], ["instagram", "https://user:hidden-test-marker@instagram.com/"],
    ["android_store_url", "https://play.google.com/store?token=hidden-test-marker"], ["facebook", "https://facebook.com/" + "s".repeat(1000)],
  ]) {
    const result = await call(key, { value, revision }).expect(400);
    assert.equal(result.body.success, "0");
    assert.equal(result.body.data.field, key === "apikey" ? "key" : "value");
    assert.ok(!JSON.stringify(result.body).includes("hidden-test-marker"));
  }
  await call("site_name", { value: "Site", revision: "bad" }).expect(400);
  await call("site_name", { value: "Site", revision, extra: true }).expect(400);
  assert.equal(queries.length, 0);
});

test("field limits, optional clearing and legacy unsafe values are handled explicitly", async () => {
  rows.find(row => row.config_key === "youtube").config_value = "https://youtube.com/?token=never-publish";
  const result = await call().expect(200);
  assert.ok(!JSON.stringify(result.body).includes("never-publish"));
  const fields = new Map(result.body.data.rows.map(field => [field.key, field]));
  assert.equal(fields.get("youtube").value, null);
  for (const [key, size] of [["site_name", 100], ["meta_description", 150], ["company_address", 255], ["instagram", 1000]]) {
    let { revision } = fields.get(key);
    for (const length of [size - 1, size, size + 1]) {
      const value = (key === "instagram" ? "https://instagram.com/" : "a").padEnd(length, "x");
      const changed = await call(key, { value, revision }).expect(length > size ? 400 : 200);
      if (length <= size) revision = changed.body.data.setting.revision;
    }
  }
  const cleared = await call("facebook", { value: "", revision: fields.get("facebook").revision }).expect(200);
  assert.equal(cleared.body.data.setting.value, "");
});

test("missing rows are never inserted and storage failures stay generic", async () => {
  rows = [];
  const result = await call().expect(200);
  assert.deepEqual(result.body.data.rows, []);
  await call("site_name", { value: "Site", revision: "a".repeat(64) }).expect(404);
  sequelize.query.mock.mockImplementation(async () => { throw new Error("private database detail"); });
  const failure = await call().expect(503);
  assert.equal(failure.body.success, "0");
  assert.ok(!JSON.stringify(failure.body).includes("private database detail"));
});

test("a postal address can keep its line breaks and a logging failure cannot undo a successful update", async () => {
  const { revision } = (await call().expect(200)).body.data.rows.find(row => row.key === "company_address");
  const value = "Example Street\nSydney NSW";
  log.writeActivity.mock.mockImplementation(async () => { throw new Error("Audit unavailable"); });
  const saved = await call("company_address", { value, revision }).expect(200);
  assert.equal(saved.body.data.setting.value, value);
  assert.equal(rows.find(row => row.config_key === "company_address").config_value, value);
});

test("listing limits use the current other bound and never permit more photos or dogs than the app can handle", async () => {
  const result = await call().expect(200);
  const fields = new Map(result.body.data.rows.map(field => [field.key, field]));
  const maximum = fields.get("space_photo_max_count");
  const minimum = fields.get("space_photo_min_count");
  assert.deepEqual([maximum.min, maximum.max, minimum.min, minimum.max], [6, 20, 1, 20]);
  for (const value of ["0", "5", "21", "1.5", "-1", "9999999"]) {
    await call(maximum.key, { value, revision: maximum.revision }).expect(400);
  }
  const saved = await call(maximum.key, { value: "6", revision: maximum.revision }).expect(200);
  assert.equal(saved.body.data.related.max, 6);
  await call(minimum.key, { value: "7", revision: minimum.revision }).expect(409);
  const dogs = fields.get("space_max_dogs_min");
  await call(dogs.key, { value: "100", revision: dogs.revision }).expect(400);
  await call(dogs.key, { value: "99", revision: dogs.revision }).expect(200);
});

test("a concurrent change to the other photo bound cannot leave a reversed range", async () => {
  const result = await call().expect(200);
  const maximum = result.body.data.rows.find(field => field.key === "space_photo_max_count");
  concurrent = true;
  await call(maximum.key, { value: "6", revision: maximum.revision }).expect(409);
  assert.equal(rows.find(row => row.config_key === maximum.key).config_value, "20");
});

test("a missing or invalid photo bound cannot loosen the other limit", async () => {
  rows.find(row => row.config_key === "space_photo_min_count").config_value = "0";
  for (const present of [true, false]) {
    if (!present) rows = rows.filter(row => row.config_key !== "space_photo_min_count");
    const result = await call().expect(200);
    const maximum = result.body.data.rows.find(field => field.key === "space_photo_max_count");
    assert.match(maximum.locked_reason, /valid value/);
    await call(maximum.key, { value: "10", revision: maximum.revision }).expect(400);
  }
  assert.equal(queries.filter(query => /^UPDATE/.test(query.sql)).length, 0);
});

test("the listing editor receives only valid numeric limits with no unrelated fields", async () => {
  assert.deepEqual(await store.readListingLimits(), { space_photo_min_count: 6, space_photo_max_count: 20, space_max_dogs_min: 2 });
  assert.deepEqual(queries[0].values.keys, ["space_photo_min_count", "space_photo_max_count", "space_max_dogs_min"]);
  rows.find(row => row.config_key === "space_max_dogs_min").config_value = "100";
  rows.find(row => row.config_key === "space_photo_min_count").config_value = "14";
  rows.find(row => row.config_key === "space_photo_max_count").config_value = "11";
  assert.deepEqual(await store.readListingLimits(), {});
});

test("the listing reader falls back only for an absent legacy table", async () => {
  for (const source of [{ code: "ER_NO_SUCH_TABLE" }, { original: { code: "ER_NO_SUCH_TABLE" } }, { parent: { code: "ER_NO_SUCH_TABLE" } }]) {
    sequelize.query.mock.mockImplementation(async () => { throw Object.assign(new Error("Absent"), source); });
    assert.deepEqual(await store.readListingLimits(), {});
  }
  sequelize.query.mock.mockImplementation(async () => { throw new Error("Unavailable"); });
  await assert.rejects(store.readListingLimits, /Unavailable/);
});
