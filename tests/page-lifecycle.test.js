const test = require("node:test");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const log = require("../src/helpers/log.helper");
const versions = require("../src/modules/builder/builder.versions");
const { prepareContent } = require("../src/modules/builder/builder.content");
const { SQL } = versions;
const actor = { id: 1, user: { id: 1 } };
const form = { draft_token: "none", live_version: 3 };

/**
 * Records the writes for one locked page without opening a database connection.
 *
 * @param {object} t - The current test context.
 * @param {object} options - Stored page and optional draft and schedule.
 * @returns {object} Writes and activity entries for this page.
 */
function fixture(t, { slug = "parks", draft = null, scheduled = [], state = "published", linked = false, deleted_date = null } = {}) {
  const writes = [];
  const activity = [];
  const source = prepareContent({ sections: [{ id: "welcome", type: "section", v: 1, blocks: [] }] });
  t.mock.method(log, "writeActivity", async event => { activity.push(event); });
  t.mock.method(sequelize, "transaction", async work => work ? work({ unit: true }) : { commit: async () => {} });
  t.mock.method(sequelize, "query", async (sql, { replacements, transaction }) => {
    if (sql.includes("GET_LOCK")) return [[{ got: 1 }]];
    if (sql.includes("RELEASE_LOCK")) return [[{ released: 1 }]];
    if (sql === SQL.MAIN) return [[{ id: 11, name: "Parks", slug, state, version_no: 3, content_type: "blocks", deleted_date }]];
    if (sql === SQL.LOCK_TRASH) return [[{ id: 11 }]];
    if (sql === SQL.PAGE_REDIRECT) return [linked ? [{ id: 19 }] : []];
    if (sql === SQL.DRAFT) return [draft ? [draft] : []];
    if (sql === SQL.SCHEDULED) return [scheduled];
    if (sql === SQL.DUE) return [[]];
    if (sql === SQL.VERSION) return [[{ id: 22, version_no: 3, content: source.text, content_hash: source.hash, content_bytes: source.bytes }]];
    if (sql === SQL.NEXT_VERSION) return [[{ next: 4 }]];
    if ([SQL.BIN_PAGE, SQL.RESTORE_PAGE, SQL.INSERT_DRAFT, SQL.UNPUBLISH, SQL.DELETE_REVISIONS, SQL.DELETE_PAGE].includes(sql)) {
      writes.push({ sql, replacements, transaction });
      return [1, 1];
    }
    throw Error("Unexpected query in page fixture");
  });
  return { writes, activity };
}

for (const [key, slug] of [["home", "parks"], ["HOME", "parks"], ["other", "/"], ["about", "about-us"]]) {
  test("a protected page cannot be binned or withdrawn by address or key " + key, async t => {
    const { writes } = fixture(t, { slug });
    assert.equal((await versions.setPageBin(key, { ...form, in_bin: true }, actor)).code, 403);
    assert.equal((await versions.unpublishPage(key, form, actor)).code, 403);
    assert.equal(writes.length, 0);
  });
}

test("switching to draft clones the published revision and withdraws the main row in one transaction", async t => {
  const { writes, activity } = fixture(t);
  const result = await versions.unpublishPage("parks", form, actor);
  assert.equal(result.code, 200);
  assert.equal(result.data.draft_token, "4.1");
  assert.deepEqual(writes.map(w => w.sql), [SQL.UNPUBLISH, SQL.INSERT_DRAFT]);
  assert.equal(writes[1].replacements.from, 22);
  assert.ok(writes[0].transaction.unit);
  assert.equal(writes[0].transaction, writes[1].transaction);
  assert.equal(activity.length, 1);
});

test("a newer draft is retained and a stale confirmation cannot withdraw it", async t => {
  const { writes } = fixture(t, { draft: { version_no: 4, lock_version: 7 } });
  assert.equal((await versions.unpublishPage("parks", form, actor)).code, 409);
  assert.equal((await versions.setPageBin("parks", { ...form, in_bin: true }, actor)).code, 409);
  assert.equal(writes.length, 0);
  const result = await versions.unpublishPage("parks", { ...form, draft_token: "4.7" }, actor);
  assert.equal(result.data.draft_token, "4.7");
  assert.deepEqual(writes.map(w => w.sql), [SQL.UNPUBLISH]);
});

test("a pending release cannot silently republish a withdrawn or restored page", async t => {
  const { writes } = fixture(t, { scheduled: [{ version_no: 4 }] });
  assert.equal((await versions.setPageBin("parks", { ...form, in_bin: true }, actor)).code, 409);
  assert.equal((await versions.unpublishPage("parks", form, actor)).code, 409);
  assert.equal(writes.length, 0);
});

for (const in_bin of [true, false]) {
  test(in_bin ? "moves a custom page to the bin" : "restores a custom page with its previous versions", async t => {
    const { writes } = fixture(t, { deleted_date: in_bin ? null : "2026-10-31" });
    assert.equal((await versions.setPageBin("parks", { ...form, in_bin }, actor)).code, 200);
    assert.deepEqual(writes.map(w => w.sql), [in_bin ? SQL.BIN_PAGE : SQL.RESTORE_PAGE]);
  });
}

const trashed = { deleted_date: "2026-12-17 12:14:18" };
const confirmed = { ...form, page_id: 11, confirm: true, trashed_at: trashed.deleted_date };
for (const [reason, opts, body, code] of [
  ["active page", {}, confirmed, 409],
  ["homepage", { ...trashed, slug: "/" }, confirmed, 403],
  ["wrong page", trashed, { ...confirmed, page_id: 15 }, 409],
  ["replaced draft", trashed, { ...confirmed, draft_token: "1.1" }, 409],
  ["second move to Trash", trashed, { ...confirmed, trashed_at: "2026-12-16 10:30:00" }, 409],
  ["missing confirmation", trashed, { ...confirmed, confirm: false }, 422],
  ["scheduled revision", { ...trashed, scheduled: [{ version_no: 4 }] }, confirmed, 409],
  ["linked redirect", { ...trashed, linked: true }, confirmed, 409],
]) {
  test("permanent deletion refuses " + reason, async t => {
    const { writes, activity } = fixture(t, opts);
    assert.equal((await versions.deletePermanently("parks", body, actor)).code, code);
    assert.deepEqual(writes, []);
    assert.deepEqual(activity, []);
  });
}

test("permanent deletion removes only the confirmed trashed page and its revisions together", async t => {
  const { writes, activity } = fixture(t, trashed);
  const result = await versions.deletePermanently("parks", confirmed, actor);
  assert.equal(result.code, 200);
  assert.deepEqual(writes.map(w => w.sql), [SQL.DELETE_REVISIONS, SQL.DELETE_PAGE]);
  assert.match(SQL.DELETE_REVISIONS, /kind='revision' AND parent_id=:main/);
  assert.match(SQL.DELETE_PAGE, /deleted_date=:trashed/);
  assert.equal(writes[0].replacements.main, 11);
  assert.ok(writes[0].transaction.unit);
  assert.equal(writes[0].transaction, writes[1].transaction);
  assert.equal(activity.length, 1);
});
