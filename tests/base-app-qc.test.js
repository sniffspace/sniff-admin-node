// Base application QC - the contract every module will stand on.
// Health, envelope, 404, body parsing limits, CORS allow-list, security headers,
// paging rules and the environment gate. No database, no network: database.ping
// is replaced per test.
const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const database = require("../src/bootstrap/database");
const app = require("../src/bootstrap/app");
const env = require("../src/config/env");
const paging = require("../src/helpers/pagination.helper");
const response = require("../src/helpers/response.helper");

const realPing = database.ping;
beforeEach(() => {
  database.ping = realPing;
});

/* ===================== /health ===================== */

test("GET /health answers 200 {status:'ok'} when the database answers, and states nothing else", async () => {
  database.ping = async () => {};
  const res = await request(app).get("/health");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { status: "ok" });
  for (const leak of ["version", "env", "host", "node", "uptime"]) assert.equal(leak in res.body, false, `must not expose ${leak}`);
});

test("GET /health answers 503 when the database rejects, and when it does not answer in time", async () => {
  database.ping = async () => { throw new Error("ECONNREFUSED"); };
  let res = await request(app).get("/health");
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { status: "down" });

  database.ping = () => new Promise(() => {}); // never settles; HEALTH_DB_TIMEOUT_MS=200 in _setup
  res = await request(app).get("/health");
  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { status: "down" });
});

/* ===================== envelope + routing ===================== */

test("GET /api answers the envelope with success '1' (a string) and a type", async () => {
  const res = await request(app).get("/api");
  assert.equal(res.status, 200);
  assert.equal(res.body.success, "1");
  assert.equal(typeof res.body.message, "string");
  assert.equal(res.body.type, "ok");
});

test("an unknown route is a 404 in the envelope, never Express's HTML page", async () => {
  for (const path of ["/api/nope", "/nope", "/api/not-a-module/1/x"]) {
    const res = await request(app).get(path);
    assert.equal(res.status, 404, path);
    assert.equal(res.body.success, "0");
    assert.equal(res.body.type, "not_found");
    assert.match(res.body.message, /does not exist/);
  }
});

test("a body that is not JSON is a 400 in the envelope; one over 1 MB is a 413", async () => {
  const bad = await request(app).post("/api").set("Content-Type", "application/json").send("{not json");
  assert.equal(bad.status, 400);
  assert.equal(bad.body.success, "0");
  assert.equal(bad.body.type, "bad_json");

  const big = await request(app).post("/api").set("Content-Type", "application/json").send(JSON.stringify({ blob: "x".repeat(1024 * 1024 + 10) }));
  assert.equal(big.status, 413);
  assert.equal(big.body.success, "0");
  assert.equal(big.body.type, "payload_too_large");
});

test("security headers are present and the framework header is gone", async () => {
  const res = await request(app).get("/api");
  assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.ok(res.headers["x-frame-options"]);
  assert.equal(res.headers["x-powered-by"], undefined);
});

/* ===================== CORS ===================== */

test("CORS: an allowed origin is echoed (trailing slash in the list tolerated); an unknown origin gets no CORS headers; no Origin passes", async () => {
  const allowed = await request(app).get("/api").set("Origin", "http://localhost:5173");
  assert.equal(allowed.headers["access-control-allow-origin"], "http://localhost:5173");
  assert.equal(allowed.headers["access-control-allow-credentials"], "true");

  const allowedSlash = await request(app).get("/api").set("Origin", "https://admin.example.test");
  assert.equal(allowedSlash.headers["access-control-allow-origin"], "https://admin.example.test");

  const denied = await request(app).get("/api").set("Origin", "https://evil.example");
  assert.equal(denied.headers["access-control-allow-origin"], undefined);

  const preflight = await request(app).options("/api").set("Origin", "http://localhost:5173").set("Access-Control-Request-Method", "POST");
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers["access-control-allow-methods"], /POST/);
});

/* ===================== response helper ===================== */

test("response.error: a driver string instead of a status becomes a plain 500 system_error; a real 4xx keeps its message", () => {
  const made = () => {
    const out = { code: 0, body: null };
    return { out, res: { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } } };
  };
  let m = made();
  response.error(m.res, "ER_DUP_ENTRY: duplicate", "ER_DUP_ENTRY");
  assert.equal(m.out.code, 500);
  assert.equal(m.out.body.type, "system_error");
  assert.equal(m.out.body.message, response.GENERIC_ERROR_MESSAGE);

  m = made();
  response.error(m.res, "Space not found.", 404, "not_found", { id: 5 });
  assert.equal(m.out.code, 404);
  assert.deepEqual(m.out.body, { success: "0", type: "not_found", message: "Space not found.", data: { id: 5 } });

  m = made();
  response.list(m.res, "Spaces", "space_list", { rows: [51], total: 51, page: 3, perPage: 25 });
  assert.equal(m.out.code, 200);
  const { pagination, range, ...records } = m.out.body.data;
  assert.deepEqual(records, { rows: [51], total: 51, page: 3, per_page: 25, total_pages: 3 });
  assert.deepEqual(range, { from: 51, to: 51 });
  assert.equal(pagination.summary, "Showing 51–51 of 51");
});

/* ===================== paging rules ===================== */

test("parseListQuery: every bad value falls back, every good value is kept, nothing ever throws", () => {
  const opts = { sortable: ["id", "name", "created_date"], defaultSort: "created_date", defaultOrder: "desc" };
  const d = paging.parseListQuery({}, opts);
  assert.deepEqual(d, { page: 1, perPage: 25, offset: 0, limit: 25, sort: "created_date", order: "desc" });

  assert.equal(paging.parseListQuery({ page: "0" }, opts).page, 1);
  assert.equal(paging.parseListQuery({ page: "-3" }, opts).page, 1);
  assert.equal(paging.parseListQuery({ page: "abc" }, opts).page, 1);
  assert.equal(paging.parseListQuery({ page: "2.5" }, opts).page, 1);
  assert.equal(paging.parseListQuery({ page: "3" }, opts).page, 3);
  assert.equal(paging.parseListQuery({ page: "3" }, opts).offset, 50);
  assert.equal(paging.parseListQuery({ page: String(paging.MAX_PAGE + 1) }, opts).page, paging.MAX_PAGE);

  assert.equal(paging.parseListQuery({ per_page: "7" }, opts).perPage, 25);
  assert.equal(paging.parseListQuery({ per_page: "10" }, opts).perPage, 10);
  assert.equal(paging.parseListQuery({ per_page: "100" }, opts).perPage, 100);
  assert.equal(paging.parseListQuery({ per_page: "101" }, opts).perPage, 25);
  assert.equal(paging.parseListQuery({ per_page: "abc" }, opts).perPage, 25);

  assert.equal(paging.parseListQuery({ sort: "name" }, opts).sort, "name");
  assert.equal(paging.parseListQuery({ sort: "password" }, opts).sort, "created_date", "a column that is not sortable is ignored");
  assert.equal(paging.parseListQuery({ sort: "name; DROP TABLE" }, opts).sort, "created_date");
  assert.equal(paging.parseListQuery({ order: "ASC" }, opts).order, "asc");
  assert.equal(paging.parseListQuery({ order: "sideways" }, opts).order, "desc");

  assert.deepEqual(paging.orderClause({ sort: "name", order: "asc" }), [["name", "ASC"], ["id", "ASC"]]);
  assert.deepEqual(paging.orderClause({ sort: "id", order: "desc" }), [["id", "DESC"]], "no duplicate id key");
});

test("listQuerySchema: friendly messages for a wrong per_page / sort / order / long search", () => {
  const schema = paging.listQuerySchema(["id", "name"]);
  assert.match(schema.validate({ per_page: 7 }).error.message, /Rows per page must be one of 10, 25, 50, 100/);
  assert.match(schema.validate({ sort: "password" }).error.message, /Sort must be one of id, name/);
  assert.match(schema.validate({ order: "up" }).error.message, /Order must be asc or desc/);
  assert.match(schema.validate({ search: "x".repeat(101) }).error.message, /too long/);
  assert.equal(schema.validate({ page: 2, per_page: 50, sort: "name", order: "ASC", search: "" }).error, undefined);
});

/* ===================== environment gate ===================== */

test("assertNodeEnv accepts exactly development | test | production and refuses every other spelling", () => {
  for (const ok of ["development", "test", "production"]) assert.equal(env.assertNodeEnv({ NODE_ENV: ok }), ok);
  for (const bad of ["prod", "Development", "PRODUCTION", "staging", "", undefined, " test"]) {
    assert.throws(() => env.assertNodeEnv({ NODE_ENV: bad }), /NODE_ENV must be exactly one of/, String(bad));
  }
});

test("assertRequiredKeys names every missing key at once, and insists on a long secret in production", () => {
  assert.throws(() => env.assertRequiredKeys({ NODE_ENV: "development" }), /DB_HOST, DB_NAME, DB_USER, ADMIN_SESSION_SECRET, LARAVEL_BASE_URL, MAIL_FROM/);
  assert.throws(
    () => env.assertRequiredKeys({ NODE_ENV: "production", DB_HOST: "h", DB_NAME: "d", DB_USER: "u", ADMIN_SESSION_SECRET: "short", LARAVEL_BASE_URL: "https://l.example", MAIL_FROM: "a@b.c" }),
    /at least 32 characters/,
  );
  const prod = { NODE_ENV: "production", DB_HOST: "h", DB_NAME: "d", DB_USER: "u", ADMIN_SESSION_SECRET: "x".repeat(32), MAIL_FROM: "a@b.c" };
  assert.throws(() => env.assertRequiredKeys(prod), /LARAVEL_BASE_URL/, "Laravel address is required");
  assert.throws(() => env.assertRequiredKeys({ ...prod, LARAVEL_BASE_URL: "http://laravel.local" }), /LARAVEL_ALLOW_HTTP=1/, "http in production needs the explicit switch");
  assert.doesNotThrow(() => env.assertRequiredKeys({ ...prod, LARAVEL_BASE_URL: "http://laravel.local", LARAVEL_ALLOW_HTTP: "1" }));
  assert.doesNotThrow(() => env.assertRequiredKeys({ ...prod, LARAVEL_BASE_URL: "https://laravel.example" }));
  assert.throws(() => env.assertRequiredKeys({ ...prod, LARAVEL_BASE_URL: "ftp://x" }), /must start with http/);
  assert.throws(() => env.assertRequiredKeys({ ...prod, LARAVEL_BASE_URL: "not a url" }), /not a valid address/);
  assert.deepEqual(env.corsOrigins({ CORS_ALLOWED_ORIGINS: " http://a/ ,, https://b " }), ["http://a", "https://b"]);
  assert.deepEqual(env.corsOrigins({}), []);
});
