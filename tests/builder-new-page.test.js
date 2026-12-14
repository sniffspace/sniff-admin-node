const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const activity = require("../src/helpers/log.helper");
const versions = require("../src/modules/builder/builder.versions");
const redirects = require("../src/modules/builder/builder.redirects");
const validator = require("../src/modules/builder/builder.validator");

test("a new address must fit the public reader and leave existing routes to the app", () => {
  for (const slug of ["a".repeat(99), "b".repeat(100), "walks/quiet-parks"]) {
    assert.equal(validator.createPage.validate({ name: "Quiet parks", slug }).error, undefined);
  }
  for (const slug of ["", "a".repeat(101), "Walks", "api", "admin/tools", "blog/news", "myadmin", "my-account", "host-a-space/more", "space-detail/45", "templates/example", "foo//bar"]) {
    assert.ok(validator.createPage.validate({ name: "Quiet parks", slug }).error, slug);
  }
});

test("creating a page reserves a new address and starts its first private draft together", async (t) => {
  const writes = [];
  const locks = [];
  const transaction = { commit: async () => {} };
  t.mock.method(sequelize, "transaction", async (work) => work ? work(transaction) : transaction);
  t.mock.method(activity, "writeActivity", async () => {});
  let redirected = false;
  t.mock.method(sequelize, "query", async (sql, { replacements, transaction: tx }) => {
    if (sql.includes("GET_LOCK")) { locks.push(replacements.lockKey); return [[{ got: 1 }]]; }
    if (sql.includes("RELEASE_LOCK")) return [[]];
    if (sql === redirects.SQL.BY_FROM) return [redirected ? [{ id: 9 }] : []];
    if (sql === versions.SQL.INSERT_MAIN) {
      assert.equal(tx, transaction);
      assert.match(sql, /serve_from_builder/);
      assert.equal(replacements.serve, 1);
      assert.match(sql, /'unpublished'/);
      writes.push({ ...replacements });
      return [17, 1];
    }
    if (sql === versions.SQL.INSERT_DRAFT) { assert.equal(tx, transaction); writes.push({ ...replacements }); return [18, 1]; }
    throw new Error("Unexpected database operation in the new page flow");
  });
  const body = { name: "Quiet parks", slug: "walks/quiet-parks" };
  const actor = { id: 7, user: { id: 7 } };
  const created = await versions.createPage(body, actor);
  assert.equal(created.code, 200);
  assert.equal(created.data.draft_token, "1.1");
  assert.equal(created.data.key, writes[0].key);
  assert.equal(writes[0].slug, body.slug);
  assert.equal(writes[1].main, 17);
  assert.equal(JSON.parse(writes[1].content).sections[0].blocks[0].props.text, body.name);
  redirected = true;
  assert.equal((await versions.createPage(body, actor)).code, 409);
  assert.equal(writes.length, 2);
  assert.deepEqual(locks, [redirects.LOCK, redirects.LOCK]);
  assert.match(versions.SQL.COPY_LIVE, /serve_from_builder = IF\(kind = 'saved_section' OR \(kind = 'shared_part' AND entry_key IN \('site_header','site_footer'\)\), 1, serve_from_builder\)/, "publishing an existing Page manager row must keep its routing switch");
});
