const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const app = require("../src/bootstrap/app");
const session = require("../src/modules/auth/auth.session");
const access = require("../src/modules/access/access.helper");
const log = require("../src/helpers/log.helper");
const { sequelize } = require("../src/bootstrap/database");

const base = "/api/column-visibility";
const target = "customers.view:customers";
const rows = new Map();
const manager = ["admins.view", "roles.edit", "settings.edit", "customers.view"];
let actor;
let writes;

beforeEach(t => {
  rows.clear();
  writes = 0;
  actor = { id: 12, role: { id: 7 }, permissions: [...manager] };
  t.mock.method(session, "resolveSession", async () => ({ ok: true, admin: actor, user: { id: actor.id } }));
  t.mock.method(access, "getRole", async id => id === 99 ? { status: "0", code: 404 } :
    { status: "1", data: { role: { id, permissions: id === 8 ? ["settings.edit", "logs.view"] : ["customers.view"], access_type: "selected" } } });
  t.mock.method(log, "writeActivity", async () => {});
  t.mock.method(sequelize, "query", async (sql, { replacements: values }) => {
    if (/^SELECT/.test(sql)) {
      const data = Array.from(rows, ([config_key, config_value]) => ({ config_key, config_value }))
        .filter(row => row.config_key === values.enabled || row.config_key.startsWith(values.personal.slice(0,-1)) || row.config_key.startsWith(values.role.slice(0,-1)));
      return [data, null];
    }
    assert.match(sql, /^INSERT INTO dtm_configuration/);
    assert.match(sql, /ON DUPLICATE KEY UPDATE/);
    assert.ok(!sql.includes(target));
    writes++;
    rows.set(values.key, values.value);
    return [1, 1];
  });
});
afterEach(t => t.mock.restoreAll());

/**
 * Issues a guarded request with a synthetic session.
 * @param {string} path - Relative preference route.
 * @param {object} [body] - Supply a body for a save.
 * @returns {object} The local Supertest request.
 */
function call(path, body) {
  const req = body ? request(app).put(base + path).send(body) : request(app).get(base + path);
  return req.set("Authorization", "Bearer synthetic");
}

test("user overrides can show all, inherit a role again and never cross accounts", async () => {
  await call("/role/7", { list: target, hidden: ["email"] }).expect(200);
  await call("/me", { list: target, hidden: [] }).expect(200);
  const own = (await call("").expect(200)).body.data;
  assert.deepEqual(own.personal[target], []);
  assert.deepEqual(own.defaults[target], ["email"]);
  actor.id = 13;
  assert.deepEqual((await call("")).body.data.personal, {});
  actor.id = 12;
  await call("/me", { list: target, hidden: null }).expect(200);
  assert.deepEqual((await call("")).body.data.personal, {});
  assert.deepEqual((await call("/role/7")).body.data.defaults[target], ["email"]);
  assert.equal(writes, 3);
});

test("admin permissions bound the list, role and global switch independently", async () => {
  await request(app).get(base).expect(401);
  await call("/role/99").expect(404);
  await call("/role/8", { list: target, hidden: ["email"] }).expect(403);
  actor.permissions = ["customers.view"];
  await call("/role/7").expect(403);
  await call("/role/7", { list: target, hidden: [] }).expect(403);
  await call("/settings", { enabled: false }).expect(403);
  await call("/me", { list: "logs.view:logs", hidden: [] }).expect(403);
  await call("/me", { list: target, hidden: [], user_id: 7 }).expect(400);
  assert.equal(writes, 0);
});

test("a disabled switch prevents new edits but preserves existing views", async () => {
  await call("/me", { list: target, hidden: ["status"] }).expect(200);
  await call("/settings", { enabled: false }).expect(200);
  assert.equal((await call("")).body.data.enabled, false);
  await call("/me", { list: target, hidden: [] }).expect(409);
  await call("/settings", { enabled: true }).expect(200);
  assert.deepEqual((await call("")).body.data.personal[target], ["status"]);
});

test("only field keys are saved and the serialised value fits the existing column", async () => {
  for (const hidden of [null, [], ["a".repeat(63)], ["a".repeat(64)]]) await call("/me", { list: target, hidden }).expect(200);
  for (const hidden of [["a".repeat(65)], [""], ["a", "a"], ["<label>"], ["A B"], 1, [false], Array.from({length: 20}, (_,i) => "a".repeat(60) + i)]) {
    await call("/me", { list: target, hidden }).expect(400);
  }
  for (const list of ["", "customers.view:bad key", "customers.view:../a", "customers.view:" + "x".repeat(101)]) await call("/me", { list, hidden: [] }).expect(400);
  assert.equal(writes, 4);
});

test("a storage error has a safe response and no success message", async () => {
  sequelize.query.mock.mockImplementation(async () => { throw new Error("mock datastore message"); });
  const response = await call("").expect(503);
  assert.equal(response.body.success, "0");
  assert.doesNotMatch(response.body.message, /mock datastore/);
});

test("two accounts with the same role can save, reopen and reset independently", async () => {
  await call("/role/7", { list: target, hidden: ["status"] }).expect(200);
  await call("/me", { list: target, hidden: ["dogs"] }).expect(200);
  actor.id = 13;
  await call("/me", { list: target, hidden: ["email"] }).expect(200);
  await call("/me", { list: target, hidden: ["email"] }).expect(200);
  assert.equal(rows.size, 3);
  assert.deepEqual((await call("")).body.data.personal[target], ["email"]);
  assert.deepEqual((await call("/role/7")).body.data.personal, {});
  actor.id = 12;
  assert.deepEqual((await call("")).body.data.personal[target], ["dogs"]);
  await call("/me", { list: target, hidden: null }).expect(200);
  actor.id = 13;
  const current = (await call("")).body.data;
  assert.deepEqual(current.defaults[target], ["status"]);
  assert.deepEqual(current.personal[target], ["email"]);
});

test("preference storage stays bounded for each account and role, including reset markers", async () => {
  for (const scope of ["role.7", "user.12"]) {
    for (let i = 0; i < 128; i++) rows.set("admin.columns." + scope + "." + target + i, "null");
  }
  for (const path of ["/me", "/role/7"]) {
    await call(path, { list: target, hidden: ["name"] }).expect(409);
    await call(path, { list: target + "1", hidden: [] }).expect(200);
    await call(path, { list: target + "1", hidden: null }).expect(200);
  }
  actor.id = 13;
  await call("/me", { list: target, hidden: ["dogs"] }).expect(200);
});
