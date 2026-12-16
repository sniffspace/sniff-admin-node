const { test } = require("node:test");
const assert = require("node:assert/strict");
const fakeDb = require("./_fake-db");
const access = require("../src/modules/access/access.helper");
const { PERMISSIONS } = require("../src/config/permissions");

test("the role catalogue discloses both permissions controlled by the same configuration action", async (t) => {
  const db = fakeDb.install({
    Roll: [{ id: 7, name: "Operator", access_level: "admin", access_type: "selected" }],
    ModuleAction: [
      { id: 1, module_key: "mod_config", action: "site_config" },
      { id: 2, module_key: "mod_admindog", action: "dog_list" },
      { id: 3, module_key: "mod_admindog", action: "dog_edit" },
    ],
    RollAction: [],
    User: [],
  });
  t.after(() => db.restore());
  const actor = { user: { id: 8 }, role: { id: 1 }, permissions: PERMISSIONS };
  const saved = await access.updateRole(7, { permissions: ["settings.view", "dogs.view"] }, actor);
  assert.equal(saved.code, 200);
  const { data } = await access.getRole(7);
  assert.deepEqual(data.role.permissions, ["dogs.view", "settings.view", "settings.edit"]);
  assert.equal(db.tables.RollAction.length, 2);
  for (const { catalogue } of [data, (await access.listRoles()).data, saved.data]) {
    const entries = Object.fromEntries(catalogue.map(entry => [entry.key, entry]));
    assert.deepEqual(entries["settings.view"].linked_permissions, ["settings.edit"]);
    assert.deepEqual(entries["settings.edit"].linked_permissions, ["settings.view"]);
    assert.equal(entries["dogs.view"].linked_permissions, undefined);
    assert.equal(entries["dogs.edit"].linked_permissions, undefined);
    assert.equal(entries["builder.view"].linked_permissions, undefined);
  }
});
