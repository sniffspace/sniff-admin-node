const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const auth = require("../src/middlewares/auth.middleware");
const { PERMISSIONS } = require("../src/config/permissions");

test("the role editor and server recognise exactly the same permissions", () => {
  const source = readFileSync(path.join(__dirname, "../../react-admin/src/data/permissions.ts"), "utf8");
  const keys = [...source.matchAll(/\bkey: '([a-z_.]+)'/g)].map(match => match[1]);
  assert.deepEqual(keys.sort(), [...PERMISSIONS].sort());
});

test("every protected module action invokes the declared permission policy before its handler", t => {
  const policies = new Map();
  for (const name of ["requirePermission", "requireAnyPermission"]) {
    const factory = auth[name];
    t.mock.method(auth, name, (...keys) => {
      const check = factory(...keys);
      policies.set(check, { keys, any: name === "requireAnyPermission" });
      return check;
    });
  }
  const modules = ["bookings", "builder", "chat", "coupons", "customers", "dashboard", "dogs", "gift-cards", "incidents",
    "logs", "media", "options", "pages", "reviews", "space-alerts", "spaces"];
  const routers = modules.map(key => [key, require("../src/modules/" + key + "/" + key + ".routes")]);
  const { roles, admins } = require("../src/modules/access/access.routes");
  const { payoutsRouter, transactionsRouter } = require("../src/modules/finance/finance.routes");
  routers.push(["roles", roles], ["admins", admins], ["payouts", payoutsRouter], ["transactions", transactionsRouter],
    ["provider bookings", require("../src/modules/finance/provider-bookings.routes")]);
  let routes = 0;
  for (const [name, router] of routers) {
    const shared = [];
    for (const layer of router.stack) {
      if (!layer.route) { shared.push(layer.handle); continue; }
      const chain = shared.concat(layer.route.stack.map(handler => handler.handle));
      const label = name + " " + layer.route.path;
      const checks = chain.filter(check => policies.has(check));
      assert.ok(chain.includes(auth.requireAdmin), label);
      assert.ok(checks.length, label);
      routes++;
      for (const check of checks) {
        const { keys, any } = policies.get(check);
        assert.ok(keys.length > 0 && chain.indexOf(check) > chain.indexOf(auth.requireAdmin), label);
        const attempts = [[], keys, ...keys.map(key => [key])];
        for (const permissions of attempts) {
          let response;
          const res = { status(code) { this.code = code; return this; }, json(body) { response = body; } };
          let allowed = false;
          check({ admin: { permissions } }, res, () => { allowed = true; });
          assert.equal(allowed, any ? permissions.length > 0 : keys.every(key => permissions.includes(key)), label);
          if (!allowed) {
            assert.equal(res.code, 403);
            assert.equal(response.success, "0");
            assert.equal(response.type, "permission");
          }
        }
      }
    }
  }
  t.diagnostic(routers.length + " module routers and " + routes + " protected actions checked without invoking a controller");
});
