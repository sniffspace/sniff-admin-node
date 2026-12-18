const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const app = require("../src/bootstrap/app");
const session = require("../src/modules/auth/auth.session");
const models = require("../src/models");
const settings = require("../src/modules/site-config/site-config.store");

/**
 * Exercises the HTTP routes with isolated catalogue entries and a synthetic administrator.
 *
 * @param {object} t - The test context.
 * @param {string[]} permissions - Granted permissions.
 * @returns {Function} Authenticated GET request builder.
 */
function catalogues(t, permissions = ["admins.view", "settings.view"]) {
  t.mock.method(session, "resolveSession", async () => ({
    ok: true, admin: { id: 1, permissions }, user: { id: 1 }, authId: 20,
  }));
  t.mock.method(models.Roll, "findAll", async () => [
    { id: 81192, name: "Café support", access_level: "admin", access_type: "all" },
    { id: 10, name: "Operations", access_level: "admin", access_type: "all" },
    { id: 81193, name: "Support", access_level: "front", access_type: "all" },
  ]);
  t.mock.method(models.ModuleAction, "findAll", async () => []);
  t.mock.method(models.User, "count", async () => []);
  t.mock.method(settings, "list", async () => [
    { key: "site_name", label: "Site name", group: "Site and contact", help: "Visible to visitors", value: "Example119" },
    { key: "ticktok", label: "TikTok", group: "Social links", help: "Public profile", value: "Example" },
  ]);
  return (path, query = {}) => request(app).get("/api/" + path).set("Authorization", "Bearer test").query(query);
}

test("site settings search spans group, label, value and help with exact category and stable choices", async t => {
  const get = catalogues(t);
  const { body: { data } } = await get("site-config", { search: "119 Visitors SITE" }).expect(200);
  assert.deepEqual(data.rows.map(row => row.key), ["site_name"]);
  assert.deepEqual(data.groups, ["Site and contact", "Social links"]);
  assert.equal(data.available, 2);
  assert.equal(data.total, 1);
  const empty = await get("site-config", { category: "Social links", search: "Visitors" }).expect(200);
  assert.equal(empty.body.data.total, 0);
  assert.equal(empty.body.data.available, 2);
  assert.deepEqual(empty.body.data.rows, []);
  await get("site-config", { category: "Unknown" }).expect(400);
});

test("role search matches a partial ID and a name in either order without including front roles", async t => {
  const get = catalogues(t);
  for (const search of ["119 CAFÉ", "support  119", "cafe #119", "119 119 supp"]) {
    const { body: { data } } = await get("roles", { search }).expect(200);
    assert.deepEqual(data.rows.map(row => row.id), [81192]);
    assert.equal(data.total, 1);
    assert.equal(data.available, 2);
  }
  assert.equal((await get("roles", { search: "119 Oper" })).body.data.total, 0);
});

for (const path of ["roles", "site-config"]) {
  test(path + " validates search length and keeps wildcards literal", async t => {
    const get = catalogues(t);
    for (const length of [99, 100]) await get(path, { search: "s".repeat(length) }).expect(200);
    await get(path, { search: "s".repeat(101) }).expect(400);
    assert.equal((await get(path, { search: "%_" })).body.data.total, 0);
    assert.equal((await get(path, { search: "" })).body.data.total, 2);
  });
  test(path + " keeps searches behind their permission", async t => {
    await catalogues(t, [])(path, { search: "119" }).expect(403);
  });
}
