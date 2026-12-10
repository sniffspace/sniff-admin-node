// Page builder P1.4 (owner's go, 9 December 2026): versions as dtm_page rows, like WordPress.
// Pinned here: a first save makes the main row and version 1 together; autosave goes into the one
// open draft and a stale token is refused; publish freezes the draft and copies it into the main row
// in one transaction (two publishes at once: one wins; a failure halfway changes nothing); a
// scheduled version goes live on the first request after its time, with no cron, and can be
// cancelled before then; a restore makes a draft and leaves history as it was; a second open draft
// is refused by the database; "what was live at T" has one answer; each admin sees that another is
// editing. Nothing reaches a database: a small in-memory dtm_page answers the module's own
// statements, matched by the SQL constants the module exports.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { UniqueConstraintError, DatabaseError } = require("sequelize");

const { sequelize } = require("../src/bootstrap/database");
const log = require("../src/helpers/log.helper");
const versions = require("../src/modules/builder/builder.versions");
const content = require("../src/modules/builder/builder.content");

const { SQL } = versions;
const ENTRY = { kind: "page", key: "parks", name: "Parks", slug: "parks", contentType: "blocks" };
const ADMIN = { id: 1, user: { id: 1 } };
const OTHER = { id: 5, user: { id: 5 } };
/* 9 December 2026, 10:00:00 in Sydney (UTC+11 in summer). */
const T0 = new Date("2026-12-08T23:00:00Z");
const at = (seconds) => ({ now: new Date(T0.getTime() + seconds * 1000) });
const pageOf = (title) => ({ title, sections: [{ id: "s1", blocks: [{ type: "text", text: `${title} \u{1F415}` }] }] });

let rows = [];
let sqls = [];
let logs = [];
let failOn = null;
let lockFree = true;
let copyMisses = false;
const saved = {};

const isMain = (row) => row.parent_id === null && row.kind !== "revision";
const draftOf = (main) => rows.find((row) => row.kind === "revision" && row.state === "draft" && row.parent_id === main) || null;
const byId = (id) => rows.find((row) => row.id === id);
const changed = (n) => [{ affectedRows: n }, { affectedRows: n }];
const duplicate = (key) => new UniqueConstraintError({ message: "Validation error", parent: Object.assign(new Error(`Duplicate entry for key 'dtm_page.${key}'`), { code: "ER_DUP_ENTRY", errno: 1062, sqlMessage: `Duplicate entry '7' for key 'dtm_page.${key}'` }) });
/* The stored DATETIME as mysql2 hands it back under timezone +00:00: a Date. */
const asDate = (wall) => (wall ? new Date(`${wall.replace(" ", "T")}Z`) : null);
const out = (row) => ({ ...row, published_date: asDate(row.published_date), publish_at: asDate(row.publish_at), editing_since: asDate(row.editing_since), updated_date: asDate(row.updated_date) });

/* A tiny dtm_page: only the statements builder.versions runs, with the table's unique keys. */
function runSql(sql, r) {
  if (failOn === sql) throw new DatabaseError(Object.assign(new Error("Lock wait timeout exceeded"), { code: "ER_LOCK_WAIT_TIMEOUT", errno: 1205 }));
  if (String(sql).includes("GET_LOCK")) return [[{ got: lockFree ? 1 : 0 }], []];
  if (String(sql).includes("RELEASE_LOCK")) return [[{ released: 1 }], []];
  const draftGuard = (row) => row && row.id === r.id && row.kind === "revision" && row.state === "draft" && row.lock_version === r.revision;
  switch (sql) {
    case SQL.MAIN:
      return [rows.filter((row) => isMain(row) && `${row.kind}:${row.entry_key}` === r.entry).map(out), []];
    case SQL.DRAFT:
      return [[draftOf(r.main)].filter(Boolean).map(out), []];
    case SQL.SCHEDULED:
      return [rows.filter((row) => row.parent_id === r.main && row.state === "scheduled").sort((a, b) => (a.publish_at + a.version_no).localeCompare(b.publish_at + b.version_no)).map(out), []];
    case SQL.DUE:
      return [rows.filter((row) => row.parent_id === r.main && row.kind === "revision" && row.state === "scheduled" && row.publish_at <= r.now).sort((a, b) => a.publish_at.localeCompare(b.publish_at) || a.version_no - b.version_no).map(out), []];
    case SQL.BY_ID:
      return [rows.filter((row) => row.id === r.id && row.kind === "revision").map(out), []];
    case SQL.HISTORY:
      return [rows.filter((row) => row.parent_id === r.main && row.kind === "revision").sort((a, b) => b.version_no - a.version_no).slice(r.offset, r.offset + r.limit).map(({ content, ...row }) => ({ ...out(row), restored_from_version: row.restored_from_id ? byId(row.restored_from_id).version_no : null })), []];
    case SQL.HISTORY_COUNT:
      return [[{ total: rows.filter((row) => row.parent_id === r.main && row.kind === "revision").length }], []];
    case SQL.NEXT_VERSION:
      return [[{ next: Math.max(0, ...rows.filter((row) => row.parent_id === r.main).map((row) => row.version_no)) + 1 }], []];
    case SQL.INSERT_MAIN: {
      if (rows.some((row) => isMain(row) && row.kind === r.kind && row.entry_key === r.key)) throw duplicate("uq_page_main_entry");
      if (r.kind === "page" && rows.some((row) => isMain(row) && row.kind === "page" && row.slug === r.slug)) throw duplicate("uq_page_address");
      const id = rows.length + 1;
      rows.push({ id, kind: r.kind, entry_key: r.key, parent_id: null, slug: r.slug, name: r.name, state: "unpublished", version_no: 0, lock_version: 0, content_type: r.type, content: null, content_bytes: 0, content_hash: null, note: null, published_by: null, published_date: null, publish_at: null, editing_by: null, editing_since: null, updated_by: r.by, updated_date: r.now, restored_from_id: null });
      return [id, 1];
    }
    case SQL.INSERT_DRAFT: {
      if (draftOf(r.main)) throw duplicate("uq_page_open_draft");
      if (rows.some((row) => row.parent_id === r.main && row.version_no === r.version)) throw duplicate("uq_page_version");
      const id = rows.length + 1;
      rows.push({ id, kind: "revision", entry_key: r.key, parent_id: r.main, slug: r.slug, name: r.name, state: "draft", version_no: r.version, lock_version: 1, content_type: r.type, content: r.content, content_bytes: r.bytes, content_hash: r.hash, note: r.note, published_by: null, published_date: null, publish_at: null, editing_by: null, editing_since: null, updated_by: r.by, updated_date: r.now, restored_from_id: r.from });
      return [id, 1];
    }
    case SQL.SAVE_DRAFT: {
      const row = byId(r.id);
      if (!draftGuard(row)) return changed(0);
      Object.assign(row, { content: r.content, content_bytes: r.bytes, content_hash: r.hash, note: r.note, restored_from_id: r.from, lock_version: row.lock_version + 1, updated_by: r.by, updated_date: r.now });
      return changed(1);
    }
    case SQL.FREEZE: {
      const row = byId(r.id);
      if (!draftGuard(row)) return changed(0);
      Object.assign(row, { state: "published", published_by: r.by, published_date: r.at });
      return changed(1);
    }
    case SQL.FREEZE_DUE: {
      const row = byId(r.id);
      if (!row || row.state !== "scheduled" || !(row.publish_at <= r.now)) return changed(0);
      Object.assign(row, { state: "published", published_by: row.updated_by, published_date: r.at });
      return changed(1);
    }
    case SQL.COPY_LIVE: {
      const row = byId(r.main);
      if (copyMisses || !row || !isMain(row)) return changed(0);
      Object.assign(row, { state: "published", version_no: r.version, content: r.content, content_bytes: r.bytes, content_hash: r.hash, note: r.note, published_by: r.by, published_date: r.at, updated_by: r.by, updated_date: r.now, lock_version: row.lock_version + 1 });
      return changed(1);
    }
    case SQL.SCHEDULE: {
      const row = byId(r.id);
      if (!draftGuard(row)) return changed(0);
      Object.assign(row, { state: "scheduled", publish_at: r.at, updated_by: r.by, updated_date: r.now });
      return changed(1);
    }
    case SQL.UNSCHEDULE: {
      const row = rows.find((x) => x.parent_id === r.main && x.version_no === r.version && x.kind === "revision" && x.state === "scheduled");
      if (!row) return changed(0);
      if (draftOf(r.main)) throw duplicate("uq_page_open_draft");
      Object.assign(row, { state: "draft", publish_at: null, lock_version: row.lock_version + 1, updated_by: r.by, updated_date: r.now });
      return changed(1);
    }
    case SQL.DISCARD: {
      const row = byId(r.id);
      if (!draftGuard(row)) return changed(0);
      Object.assign(row, { state: "discarded", updated_by: r.by, updated_date: r.now });
      return changed(1);
    }
    case SQL.VERSION:
      return [rows.filter((row) => row.parent_id === r.main && row.version_no === r.version && row.kind === "revision" && row.state === "published").map(out), []];
    case SQL.LIVE_AT:
      return [rows.filter((row) => row.parent_id === r.main && row.kind === "revision" && row.state === "published" && row.published_date <= r.at).sort((a, b) => b.published_date.localeCompare(a.published_date) || b.version_no - a.version_no).slice(0, 1).map(out), []];
    case SQL.EDITING: {
      const row = byId(r.main);
      if (!row || !isMain(row)) return changed(0);
      Object.assign(row, { editing_by: r.by, editing_since: r.now });
      return changed(1);
    }
    case SQL.STOP_EDITING: {
      const row = byId(r.main);
      if (!row || row.editing_by !== r.by) return changed(0);
      Object.assign(row, { editing_by: null, editing_since: null });
      return changed(1);
    }
    default:
      throw new Error(`The test's dtm_page does not know this statement: ${sql}`);
  }
}

beforeEach(() => {
  rows = [];
  sqls = [];
  logs = [];
  failOn = null;
  lockFree = true;
  copyMisses = false;
  Object.assign(saved, { query: sequelize.query, transaction: sequelize.transaction, write: log.writeActivity });
  // A failed transaction leaves the table as it was, as the database does.
  sequelize.transaction = async (work) => {
    if (typeof work !== "function") return { commit: async () => {}, rollback: async () => {} };
    const before = rows.map((row) => ({ ...row }));
    try {
      return await work({ fake: true });
    } catch (error) {
      rows = before;
      throw error;
    }
  };
  sequelize.query = async (sql, options = {}) => {
    sqls.push({ sql, replacements: options.replacements || {}, transaction: Boolean(options.transaction) });
    return runSql(sql, options.replacements || {});
  };
  log.writeActivity = async (entry) => {
    logs.push(entry);
    return true;
  };
});
afterEach(() => {
  sequelize.query = saved.query;
  sequelize.transaction = saved.transaction;
  log.writeActivity = saved.write;
});

const main = () => rows.find(isMain);
const version = (n) => rows.find((row) => row.kind === "revision" && row.version_no === n);
/** Saves a draft and returns its token. */
async function save(title, token = "none", when = at(0), actor = ADMIN) {
  const result = await versions.saveDraft(ENTRY, { draft_token: token, content: pageOf(title), note: title }, actor, when);
  assert.equal(result.code, 200, result.message);
  return result.data.draft_token;
}
/** Saves and publishes a version, returning the publish answer. */
async function saveAndPublish(title, when = at(0)) {
  const token = await save(title, "none", when);
  const result = await versions.publish(ENTRY, token, ADMIN, when);
  assert.equal(result.code, 200, result.message);
  return result;
}

test("P1.4: a first save makes the main row and version 1 in one transaction, in canonical form with its size and hash", async () => {
  const result = await versions.saveDraft(ENTRY, { draft_token: "none", content: pageOf("Parks"), note: "First" }, ADMIN, at(0));
  assert.equal(result.status, "1");
  assert.deepEqual({ token: result.data.draft_token, version: result.data.version }, { token: "1.1", version: 1 });
  const prepared = content.prepareContent(pageOf("Parks"));
  assert.deepEqual({ kind: main().kind, state: main().state, live: main().version_no, type: main().content_type, slug: main().slug }, { kind: "page", state: "unpublished", live: 0, type: "blocks", slug: "parks" });
  assert.deepEqual({ state: version(1).state, parent: version(1).parent_id, content: version(1).content, bytes: version(1).content_bytes, hash: version(1).content_hash, at: version(1).updated_date }, { state: "draft", parent: main().id, content: prepared.text, bytes: prepared.bytes, hash: prepared.hash, at: "2026-12-09 10:00:00" });
  const inserts = sqls.filter((s) => s.sql === SQL.INSERT_MAIN || s.sql === SQL.INSERT_DRAFT);
  assert.equal(inserts.length, 2);
  assert.ok(inserts.every((s) => s.transaction));
  assert.equal(logs.length, 1);
});

test("P1.4: a first save that fails after the main row is undone whole", async () => {
  failOn = SQL.INSERT_DRAFT;
  await assert.rejects(() => versions.saveDraft(ENTRY, { draft_token: "none", content: pageOf("Parks"), note: "" }, ADMIN, at(0)));
  assert.equal(rows.length, 0);
});

test("P1.4: autosave goes into the one open draft; a stale token is refused and nothing is overwritten", async () => {
  const first = await save("One");
  const second = await save("Two", first, at(5));
  assert.equal(second, "1.2");
  assert.equal(rows.filter((row) => row.kind === "revision").length, 1);
  const stale = await versions.saveDraft(ENTRY, { draft_token: first, content: pageOf("Mine"), note: "" }, OTHER, at(6));
  assert.deepEqual({ code: stale.code, type: stale.type, token: stale.data.draft_token, by: stale.data.updated_by }, { code: 409, type: "changed", token: "1.2", by: 1 });
  assert.equal(JSON.parse(version(1).content).title, "Two");
});

test("P1.4: content over a limit or not JSON is refused before anything is written", async () => {
  const big = await versions.saveDraft(ENTRY, { draft_token: "none", content: { t: "x".repeat(content.MAX_BYTES) }, note: "" }, ADMIN, at(0));
  assert.deepEqual({ code: big.code, type: big.type }, { code: 413, type: "too_large" });
  const bad = await versions.saveDraft(ENTRY, { draft_token: "none", content: { when: new Date(0) }, note: "" }, ADMIN, at(0));
  assert.deepEqual({ code: bad.code, type: bad.type }, { code: 400, type: "not_json" });
  assert.equal(sqls.length, 0);
});

test("P1.4: a second open draft is refused by the database and answers 409, never a second row", async () => {
  await save("One");
  // Another server process, not holding this server's lock, has just made the draft: the read sees none.
  const hidden = rows.pop();
  const realQuery = sequelize.query;
  // The other server's row is not part of this transaction, so undoing it must not take that row away.
  sequelize.transaction = async (work) => (typeof work === "function" ? work({ fake: true }) : { commit: async () => {}, rollback: async () => {} });
  sequelize.query = async (sql, options) => {
    if (sql === SQL.INSERT_DRAFT) rows.push(hidden);
    return realQuery(sql, options);
  };
  const result = await versions.saveDraft(ENTRY, { draft_token: "none", content: pageOf("Two"), note: "" }, OTHER, at(1));
  assert.deepEqual({ code: result.code, type: result.type }, { code: 409, type: "changed" });
  assert.equal(rows.filter((row) => row.state === "draft").length, 1);
  assert.equal(JSON.parse(version(1).content).title, "One");
});

test("P1.4: publish freezes the draft and copies it into the main row in one transaction", async () => {
  const token = await save("Live");
  const result = await versions.publish(ENTRY, token, ADMIN, at(60));
  assert.deepEqual({ code: result.code, version: result.data.version, at: result.data.published_date }, { code: 200, version: 1, at: "2026-12-09 10:01:00" });
  assert.deepEqual({ state: version(1).state, at: version(1).published_date, by: version(1).published_by }, { state: "published", at: "2026-12-09 10:01:00", by: 1 });
  assert.deepEqual({ state: main().state, live: main().version_no, content: main().content, hash: main().content_hash, bytes: main().content_bytes }, { state: "published", live: 1, content: version(1).content, hash: version(1).content_hash, bytes: version(1).content_bytes });
  assert.ok(sqls.filter((s) => s.sql === SQL.FREEZE || s.sql === SQL.COPY_LIVE).every((s) => s.transaction));
  assert.equal(content.verifyStored(main()), true);
});

test("P1.4: two publishes at once: one wins, the other is told, and the page is published once", async () => {
  const token = await save("Live");
  const [a, b] = await Promise.all([versions.publish(ENTRY, token, ADMIN, at(60)), versions.publish(ENTRY, token, OTHER, at(60))]);
  assert.deepEqual([a.code, b.code].sort(), [200, 409]);
  assert.equal(sqls.filter((s) => s.sql === SQL.COPY_LIVE).length, 1);
  assert.equal(main().version_no, 1);
});

test("P1.4: a publish that fails halfway changes nothing: the draft stays a draft and the live version stays live", async () => {
  await saveAndPublish("Old");
  const token = await save("New", "none", at(10));
  failOn = SQL.COPY_LIVE;
  await assert.rejects(() => versions.publish(ENTRY, token, ADMIN, at(20)));
  assert.deepEqual({ state: version(2).state, published: version(2).published_date }, { state: "draft", published: null });
  assert.deepEqual({ live: main().version_no, title: JSON.parse(main().content).title }, { live: 1, title: "Old" });
  failOn = null;
  assert.equal((await versions.publish(ENTRY, token, ADMIN, at(30))).code, 200);
});

test("P1.4: publish needs the token of the draft the admin reviewed: a draft saved again since is not published", async () => {
  const reviewed = await save("Reviewed");
  await save("Changed since", reviewed, at(5), OTHER);
  const result = await versions.publish(ENTRY, reviewed, ADMIN, at(6));
  assert.deepEqual({ code: result.code, type: result.type, token: result.data.draft_token }, { code: 409, type: "changed", token: "1.2" });
  assert.deepEqual({ state: version(1).state, live: main().version_no }, { state: "draft", live: 0 });
});

test("P1.4: if the main row does not take the copy, the frozen version is undone with it", async () => {
  const token = await save("Live");
  copyMisses = true;
  await assert.rejects(() => versions.publish(ENTRY, token, ADMIN, at(1)), /main row was not there/);
  assert.deepEqual({ state: version(1).state, published: version(1).published_date, live: main().version_no }, { state: "draft", published: null, live: 0 });
});

test("P1.4: a draft whose stored text no longer matches its hash is never published", async () => {
  const token = await save("Live");
  version(1).content = version(1).content.replace("Live", "Lime");
  const result = await versions.publish(ENTRY, token, ADMIN, at(1));
  assert.deepEqual({ code: result.code, type: result.type }, { code: 409, type: "damaged" });
  assert.equal(main().version_no, 0);
});

test("P1.4: a scheduled version goes live on the first request after its time, with no cron, dated at its own time", async () => {
  await saveAndPublish("Old");
  const token = await save("Christmas", "none", at(10));
  const past = await versions.schedule(ENTRY, { draft_token: token, publish_at: "2026-12-09 10:00:10" }, ADMIN, at(10));
  assert.deepEqual({ code: past.code, type: past.type }, { code: 400, type: "validation" });
  assert.equal((await versions.schedule(ENTRY, { draft_token: token, publish_at: "2026-12-09 25:00:00" }, ADMIN, at(10))).code, 400);
  const set = await versions.schedule(ENTRY, { draft_token: token, publish_at: "2026-12-09 11:00:00" }, ADMIN, at(10));
  assert.equal(set.code, 200);
  assert.deepEqual({ state: version(2).state, at: version(2).publish_at }, { state: "scheduled", at: "2026-12-09 11:00:00" });

  const before = await versions.open(ENTRY, ADMIN, at(3599));
  assert.deepEqual({ live: before.data.live_version, scheduled: before.data.scheduled.map((s) => [s.version, s.publish_at]) }, { live: 1, scheduled: [[2, "2026-12-09 11:00:00"]] });
  const after = await versions.open(ENTRY, ADMIN, at(3725));
  assert.deepEqual({ live: after.data.live_version, scheduled: after.data.scheduled }, { live: 2, scheduled: [] });
  assert.deepEqual({ state: version(2).state, at: version(2).published_date, title: JSON.parse(main().content).title }, { state: "published", at: "2026-12-09 11:00:00", title: "Christmas" });
  await versions.open(ENTRY, ADMIN, at(3730));
  assert.equal(sqls.filter((s) => s.sql === SQL.COPY_LIVE).length, 2, "a due version is published once");
});

test("P1.4: a schedule can be cancelled before its time, but not onto an open draft, and not after it went live", async () => {
  await saveAndPublish("Old");
  const token = await save("Later", "none", at(10));
  await versions.schedule(ENTRY, { draft_token: token, publish_at: "2026-12-09 11:00:00" }, ADMIN, at(10));
  const other = await save("Typo fix", "none", at(20));
  const blocked = await versions.cancelSchedule(ENTRY, 2, ADMIN, at(30));
  assert.deepEqual({ code: blocked.code, type: blocked.type }, { code: 409, type: "draft_open" });
  assert.equal((await versions.discard(ENTRY, other, ADMIN, at(40))).code, 200);
  assert.equal(version(3).state, "discarded");
  const cancelled = await versions.cancelSchedule(ENTRY, 2, ADMIN, at(50));
  assert.deepEqual({ code: cancelled.code, token: cancelled.data.draft_token }, { code: 200, token: "2.2" });
  assert.deepEqual({ state: version(2).state, at: version(2).publish_at }, { state: "draft", at: null });
  await versions.open(ENTRY, ADMIN, at(4000));
  assert.equal(main().version_no, 1, "a cancelled schedule never goes live");

  await versions.schedule(ENTRY, { draft_token: "2.2", publish_at: "2026-12-09 12:00:00" }, ADMIN, at(4000));
  const late = await versions.cancelSchedule(ENTRY, 2, ADMIN, at(8000));
  assert.deepEqual({ code: late.code, type: late.type, live: main().version_no }, { code: 404, type: "not_scheduled", live: 2 });
});

test("P1.4: a restore makes a draft from an earlier version; history and the live version are unchanged", async () => {
  await saveAndPublish("One");
  await saveAndPublish("Two", at(100));
  const history = JSON.stringify(rows.filter((row) => row.state === "published"));
  const result = await versions.restore(ENTRY, { draft_token: "none", version: 1 }, ADMIN, at(200));
  assert.deepEqual({ code: result.code, token: result.data.draft_token }, { code: 200, token: "3.1" });
  assert.deepEqual({ state: version(3).state, content: version(3).content, hash: version(3).content_hash, from: version(3).restored_from_id }, { state: "draft", content: version(1).content, hash: version(1).content_hash, from: version(1).id });
  assert.equal(JSON.stringify(rows.filter((row) => row.state === "published")), history);
  assert.equal(main().version_no, 2);
  assert.equal((await versions.restore(ENTRY, { draft_token: "3.1", version: 9 }, ADMIN, at(210))).code, 404);
  version(2).content = version(2).content.replace("Two", "Too");
  const damaged = await versions.restore(ENTRY, { draft_token: "3.1", version: 2 }, ADMIN, at(220));
  assert.deepEqual({ code: damaged.code, type: damaged.type }, { code: 409, type: "damaged" });
});

test("P1.4: what was live at a moment has one answer, even for two publishes in the same second", async () => {
  await saveAndPublish("One", at(0));
  await saveAndPublish("Two", at(0));
  assert.deepEqual([version(1).published_date, version(2).published_date], ["2026-12-09 10:00:00", "2026-12-09 10:00:01"]);
  await saveAndPublish("Three", at(600));
  const liveAt = async (wall) => (await versions.liveAt(ENTRY, wall)).data;
  assert.equal(await liveAt("2026-12-09 09:59:59"), null);
  assert.equal((await liveAt("2026-12-09 10:00:00")).version, 1);
  assert.equal((await liveAt("2026-12-09 10:09:59")).version, 2);
  const now = await liveAt("2026-12-09 10:10:00");
  assert.deepEqual({ version: now.version, title: now.content.title, at: now.published_date }, { version: 3, title: "Three", at: "2026-12-09 10:10:00" });
  assert.equal((await versions.liveAt(ENTRY, "yesterday")).code, 400);
  assert.equal((await versions.liveAt({ ...ENTRY, key: "nowhere" }, "2026-12-09 10:10:00")).data, null);
});

test("P1.4: each admin sees that another is editing, until that admin stops or goes quiet", async () => {
  await save("One");
  assert.equal((await versions.markEditing(ENTRY, ADMIN, at(10))).code, 200);
  assert.deepEqual((await versions.open(ENTRY, OTHER, at(20))).data.editing, { by: 1, since: "2026-12-09 10:00:10" });
  assert.equal((await versions.open(ENTRY, ADMIN, at(20))).data.editing, null, "never a notice about yourself");
  assert.equal((await versions.open(ENTRY, OTHER, at(10 + versions.EDITING_SECONDS + 1))).data.editing, null);
  await versions.markEditing(ENTRY, ADMIN, at(300));
  await versions.stopEditing(ENTRY, OTHER, at(301));
  assert.equal(main().editing_by, 1, "only the admin's own notice is taken down");
  await versions.stopEditing(ENTRY, ADMIN, at(302));
  assert.equal((await versions.open(ENTRY, OTHER, at(303))).data.editing, null);
});

test("P1.4: a Page manager page (content_type 'edits') is never written by the builder; a busy page answers 409", async () => {
  await save("One");
  main().content_type = "edits";
  const result = await versions.saveDraft(ENTRY, { draft_token: "1.1", content: pageOf("Two"), note: "" }, ADMIN, at(5));
  assert.deepEqual({ code: result.code, type: result.type }, { code: 409, type: "wrong_type" });
  assert.equal(JSON.parse(version(1).content).title, "One");
  main().content_type = "blocks";
  lockFree = false;
  assert.equal((await versions.publish(ENTRY, "1.1", ADMIN, at(6))).type, "busy");
  lockFree = true;
  assert.equal((await versions.open({ ...ENTRY, kind: "revision" }, ADMIN, at(7))).code, 400);
});

test("P2.1a: history lists every version, newest first, a page at a time, without the content", async () => {
  await saveAndPublish("One");
  await saveAndPublish("Two", at(100));
  const token = await save("Three", "none", at(200));
  await versions.discard(ENTRY, token, ADMIN, at(210));
  await versions.restore(ENTRY, { draft_token: "none", version: 1 }, ADMIN, at(220));
  const all = (await versions.history(ENTRY, { page: 1, perPage: 25 })).data;
  assert.deepEqual({ total: all.total, page: all.page, per_page: all.per_page }, { total: 4, page: 1, per_page: 25 });
  assert.deepEqual(all.rows.map((row) => [row.version, row.state]), [[4, "draft"], [3, "discarded"], [2, "published"], [1, "published"]]);
  assert.deepEqual({ at: all.rows[2].published_date, by: all.rows[2].published_by, bytes: all.rows[2].bytes, hash: all.rows[2].hash, live: all.rows[2].is_live }, { at: "2026-12-09 10:01:40", by: 1, bytes: version(2).content_bytes, hash: version(2).content_hash, live: true });
  assert.equal(all.rows[0].restored_from_version, 1);
  assert.equal(all.rows.some((row) => "content" in row), false);
  // The stand-in sorts for itself, so the statement's own order is pinned here.
  assert.match(SQL.HISTORY, /ORDER BY v\.version_no DESC LIMIT :limit OFFSET :offset$/);
  const second = (await versions.history(ENTRY, { page: 2, perPage: 2 })).data;
  assert.deepEqual(second.rows.map((row) => row.version), [2, 1]);
  assert.deepEqual((await versions.history({ ...ENTRY, key: "nowhere" }, { page: 1, perPage: 25 })).data, { rows: [], total: 0, page: 1, per_page: 25 });
});

test("P2.2: publish and schedule run the caller's check on the stored draft and refuse what it refuses; nothing is written", async () => {
  const token = await save("Unfinished");
  const seen = [];
  const check = (stored) => {
    seen.push(stored.title);
    return { status: "0", code: 400, type: "blocks_invalid", message: "No.", data: { errors: [] } };
  };
  const published = await versions.publish(ENTRY, token, ADMIN, { ...at(1), check });
  const scheduled = await versions.schedule(ENTRY, { draft_token: token, publish_at: "2026-12-09 11:00:00" }, ADMIN, { ...at(1), check });
  assert.deepEqual([published.type, scheduled.type, seen], ["blocks_invalid", "blocks_invalid", ["Unfinished", "Unfinished"]]);
  assert.deepEqual({ state: version(1).state, live: main().version_no }, { state: "draft", live: 0 });
  assert.equal((await versions.publish(ENTRY, token, ADMIN, { ...at(2), check: () => null })).code, 200);
});
