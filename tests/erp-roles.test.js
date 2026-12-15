const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fakeDb = require("./_fake-db");
const models = require("../src/models");
const access = require("../src/modules/access/access.helper");
const { PERMISSIONS } = require("../src/config/permissions");

const manager = { id: 8, role: { id: 3 }, user: { id: 8 }, permissions: ["roles.edit", "admins.view", "admins.edit"] };
let db;
beforeEach(() => {
  db = fakeDb.install({
    Roll: [
      { id: 1, name: "Full", access_level: "all", access_type: "all" },
      { id: 2, name: "Member", access_level: "front", access_type: "all" },
      { id: 3, name: "Manager", access_level: "admin", access_type: "selected" },
      { id: 4, name: "Staff", access_level: "admin", access_type: "selected" },
      { id: 5, name: "Legacy", access_level: "admin", access_type: "exclude" },
    ],
    ModuleAction: [
      { id: 1, module_key: "mod_user", action: "user_list" },
      { id: 2, module_key: "mod_user", action: "set_modules" },
      { id: 3, module_key: "mod_user", action: "user_edit" },
      { id: 4, module_key: "mod_adminspace", action: "space_list" },
    ],
    RollAction: [1, 2, 3].map(action_id => ({ roll_id: 3, action_id })).concat([{ roll_id: 5, action_id: 4 }]),
    User: [1, 1, 2, 4, 4, 4].map((roll_id, i) => ({ id: i + 1, roll_id, is_deleted: i === 5 ? "1" : "0", active: "1" })),
  });
});
afterEach(() => db.restore());

test("role list batches membership totals, coalesces grants and preserves exclusions and empty roles", async () => {
  for (let id = 6; id < 106; id++) {
    db.tables.Roll.push({ id, access_level: "admin", access_type: "selected", name: "Role " + id });
    db.tables.RollAction.push({ roll_id: id, action_id: 4 });
  }
  let reads = 0;
  for (const [model, name] of [[models.Roll, "findAll"], [models.User, "count"], [models.RollAction, "findAll"], [models.ModuleAction, "findAll"]]) {
    const read = model[name];
    model[name] = (...args) => { reads++; return read(...args); };
  }
  const { data } = await access.listRoles();
  assert.equal(data.rows.length, 104);
  assert.deepEqual(data.rows.slice(0, 4).map(r => r.users), [2, 0, 2, 0]);
  assert.deepEqual(data.rows[0].permissions, PERMISSIONS);
  assert.deepEqual(data.rows[2].permissions, []);
  assert.equal(data.rows[3].permissions.includes("spaces.view"), false);
  assert.deepEqual(data.rows.at(-1).permissions, ["spaces.view"]);
  assert.equal(reads, 4);
  assert.equal(data.catalogue.find(p => p.key === "dogs.view").assignable, false);
  assert.equal(data.catalogue.find(p => p.key === "dogs.view").full_access_only, false);
  assert.equal(data.catalogue.find(p => p.key === "bookings.refund").full_access_only, true);
  for (const entry of data.catalogue) assert.deepEqual(Object.keys(entry).sort(), ["assignable", "full_access_only", "key"]);
  assert.equal(data.catalogue.find(p => p.key === "spaces.view").assignable, true);
});

test("a role manager must retain access to the roles screen as well as editing", async () => {
  const result = await access.updateRole(3, { permissions: ["roles.edit"] }, manager);
  assert.equal(result.type, "self_lockout");
  assert.equal(db.tables.RollAction.length, 4);
});

test("a manager may delegate only the access their own role holds", async () => {
  const refused = await Promise.all([
    access.updateRole(4, { full_access: true }, manager),
    access.updateRole(4, { permissions: ["spaces.view"] }, manager),
    access.createRole({ name: "New permission", permissions: ["spaces.view"] }, manager),
    access.grantAdmin({ user_id: 3, roll_id: 1 }, manager),
    access.updateAdmin(4, { roll_id: 5 }, manager),
    access.updateAdmin(1, { is_2fa_enable: "0" }, manager),
    access.signOutEverywhere(1, manager),
  ]);
  assert.deepEqual(refused.map(r => r.code), Array(7).fill(403));
  assert.equal(db.tables.Roll.length, 5);
  assert.deepEqual(db.tables.User.map(u => u.roll_id), [1, 1, 2, 4, 4, 4]);
  assert.equal(db.tables.ActivityLog.length, 0);
  assert.equal((await access.updateRole(4, { permissions: ["admins.view"] }, manager)).code, 200);
});

test("signing out a non-admin through admin management is refused", async () => {
  assert.equal((await access.signOutEverywhere(3, { ...manager, permissions: PERMISSIONS })).code, 404);
});
