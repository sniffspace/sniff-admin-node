// Security check (Burp-style review, 22 Dec 2026): every door of the admin API, found by walking the real
// Express router - not a list kept by hand - so a route added later with no sign-in or no permission check
// fails here. Two sweeps, both in-process (no server, no database: the connection is blocked below):
//   1. no token at all  -> every route answers 401, except the few public sign-in routes;
//   2. a signed-in admin holding NO permission -> every route answers 403, except the self-service routes
//      that need only a sign-in (the admin's own profile, own access code, own column choices...).
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const database = require("../src/bootstrap/database");
const session = require("../src/modules/auth/auth.session");

/** Routes that must answer without a token: the sign-in steps, and the API's own name. */
const PUBLIC = new Set(["GET /api", "POST /api/auth/auth-app", "POST /api/auth/sign-in", "POST /api/auth/verify-code", "POST /api/auth/resend-code"]);
/** Routes any signed-in admin may use with no permission: they only ever touch the admin's own data. */
const SELF_SERVICE = new Set([
  "GET /api/time-conversions", "GET /api/auth/me", "POST /api/auth/sign-out",
  "GET /api/column-visibility", "PUT /api/column-visibility/me",
  "GET /api/identity-access", "POST /api/identity-access/start", "POST /api/identity-access/verify", "POST /api/identity-access/resend", "POST /api/identity-access/close",
  "GET /api/profile", "PUT /api/profile",
]);

/** The mount path an Express router layer was registered under. */
const prefixOf = (layer) => {
  if (layer.regexp.fast_slash) return "";
  return layer.regexp.source
    .replace("^\\/?(?=\\/|$)", "").replace(/^\^/, "").replace(/\\\//g, "/")
    .replace(/\(\?:\(\[\^\/\]\+\?\)\)/g, ":p").replace(/\/\?\(\?=\/\|\$\)$/, "").replace(/\\/g, "");
};
const walk = (stack, base, out) => {
  for (const layer of stack) {
    if (layer.route) {
      for (const method of Object.keys(layer.route.methods)) out.push({ method, path: base + (layer.route.path === "/" ? "" : layer.route.path) });
    } else if (layer.name === "router" && layer.handle.stack) {
      walk(layer.handle.stack, base + prefixOf(layer), out);
    }
  }
  return out;
};
const routes = () => walk(app._router.stack, "", []).filter((r) => r.path.startsWith("/api"));
const label = (r) => `${r.method.toUpperCase()} ${r.path}`;
const concrete = (path) => path.replace(/:[A-Za-z]+/g, "1");

let realConnection;
let realResolve;
before(() => {
  /* Nothing may reach a database from this test, even by mistake. */
  realConnection = database.sequelize.connectionManager.getConnection;
  database.sequelize.connectionManager.getConnection = async () => {
    throw new Error("no database in the door sweep");
  };
  realResolve = session.resolveSession;
});
after(() => {
  database.sequelize.connectionManager.getConnection = realConnection;
  session.resolveSession = realResolve;
});

test("the sweep really sees the admin's doors (guard against a walker that finds nothing)", () => {
  const found = routes().map(label);
  assert.ok(found.length > 150, `only ${found.length} routes found`);
  for (const door of ["GET /api/customers", "POST /api/roles", "PUT /api/site-config/:key", "GET /api/bookings/export.csv", "POST /api/auth/sign-in"]) {
    assert.ok(found.includes(door), `${door} not found`);
  }
});

test("no token: every route except the public sign-in steps answers 401", async () => {
  const open = [];
  for (const r of routes()) {
    if (PUBLIC.has(label(r))) continue;
    const res = await request(app)[r.method](concrete(r.path)).send({});
    if (res.status !== 401) open.push(`${res.status} ${label(r)}`);
  }
  assert.deepEqual(open, [], "routes that answer without a sign-in");
});

test("a signed-in admin holding no permission: every route except the self-service ones answers 403", async () => {
  session.resolveSession = async () => ({ ok: true, authId: 1, user: { id: 1 }, admin: { id: 1, name: "No rights", email: "a@b.test", permissions: [] } });
  const open = [];
  for (const r of routes()) {
    if (PUBLIC.has(label(r)) || SELF_SERVICE.has(label(r))) continue;
    const res = await request(app)[r.method](concrete(r.path)).set("Authorization", "Bearer x").send({});
    if (res.status !== 403 || res.body.type !== "permission") open.push(`${res.status} ${res.body.type} ${label(r)}`);
  }
  assert.deepEqual(open, [], "routes a permission-less admin can get past");
});
