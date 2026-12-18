const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const app = require("../src/bootstrap/app");
const session = require("../src/modules/auth/auth.session");
const { PERMISSIONS } = require("../src/config/permissions");
const fakeDb = require("./_fake-db");

let db;
beforeEach(t => {
  db = fakeDb.install({
    Roll: [
      { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
      { id: 7, name: "Operator", access_level: "admin", access_type: "selected" },
      { id: 8, name: "Manager", access_level: "admin", access_type: "all" },
    ],
    ModuleAction: [
      { id: 2, module_key: "mod_admindog", action: "dog_list" },
      { id: 3, module_key: "mod_adminspace", action: "space_list" },
      { id: 4, module_key: "mod_banner", action: "banner_list" },
    ],
    RollAction: [{ roll_id: 7, action_id: 2 }, { roll_id: 7, action_id: 4 }],
    User: [{ id: 1, roll_id: 1, active: "1", is_deleted: "0" }],
  });
  const admin = { id: 1, role: { id: 1 }, permissions: PERMISSIONS };
  t.mock.method(session, "resolveSession", async () => ({ ok: true, admin, user: { id: 1 } }));
});
afterEach(() => db.restore());

for (const [operation, method, path, fields] of [
  ["create", "post", "/api/roles", { name: "New operator" }],
  ["edit", "put", "/api/roles/7", { name: "Renamed operator" }],
  ["remove full access", "put", "/api/roles/8", { full_access: false }],
]) {
  test(operation + " rejects a mixed selection when an action is unavailable and preserves every grant", async () => {
    const before = structuredClone(db.tables);
    const auth = "Bearer synthetic";
    const { body } = await request(app).get("/api/roles").set("Authorization", auth).expect(200);
    const permission = body.data.catalogue.find(item => item.key === "customers.create");
    assert.equal(permission.assignable, false);
    assert.equal(permission.full_access_only, false);

    const result = await request(app)[method](path).set("Authorization", auth)
      .send({ ...fields, permissions: ["spaces.view", "customers.create"] });
    assert.equal(result.status, 400);
    assert.equal(result.body.type, "validation");
    assert.match(result.body.message, /unavailable/i);
    assert.deepEqual(result.body.data, { field: "permissions", permissions: ["customers.create"] });
    assert.deepEqual(db.tables, before);
  });
}
