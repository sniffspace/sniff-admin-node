const { test } = require("node:test");
const assert = require("node:assert/strict");
const { permissionsForRole } = require("../src/config/permissions");

test("customer registration is distinct from admin access and editing an existing account", () => {
  const role = { access_type: "selected" };
  const granted = action => permissionsForRole(role, [{ module_key: "mod_user", action }]);
  for (const action of ["customer_add", "customer_add_form"]) assert.deepEqual(granted(action), ["customers.create"]);
  for (const action of ["customer_edit", "user_add", "change_user_status", "verify_all"]) {
    assert.equal(granted(action).includes("customers.create"), false);
  }
});
