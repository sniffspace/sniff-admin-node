// Page builder P2.1b (owner's go, 9 December 2026), scenario LG5: a page too large for one request is sent in
// parts - /api/builder/:kind/:key/draft/parts. What this file proves:
//   1. signed out is 401, a role without the page builder 403, and every parts route asks for builder.edit;
//   2. a page larger than one request (over 8 MB) arrives in parts and is saved as ONE draft, through the same
//      checks as PUT draft, only when every part has arrived and the whole matches its size and SHA-256;
//   3. an upload belongs to the admin who started it and to its entry: anyone or anything else gets 404;
//   4. a part sent again replaces itself; missing parts can be sent after a finish that found them missing;
//      damaged parts are refused and the upload is gone; a refused save keeps the parts for another try;
//   5. finishing twice at the same moment saves once;
//   6. limits: parts, size, fingerprint, 4 MB a part, no more than the page declared, 3 open uploads an admin,
//      20 in all, 30 minutes without a part;
//   7. a problem on the server's disk answers 500 without the folder's path.
// The version engine is stubbed: nothing here reads or writes the database. Parts wait in a temporary folder.
const { test, before, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const { sequelize } = require("../src/bootstrap/database");
const versions = require("../src/modules/builder/builder.versions");
const parts = require("../src/modules/builder/builder.parts");
const builderRoutes = require("../src/modules/builder/builder.routes");
const fakeDb = require("./_fake-db");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 9, name: "Bookings only", access_level: "admin", access_type: "selected" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "Admin", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const URL = "/api/builder/page/parks";
const COMPONENT = "/api/builder/component/price_card";
const PAGE = { sections: [{ id: "s1", type: "section", v: 1, props: {}, blocks: [{ id: "b1", type: "text", v: 1, props: { text: "Parks \u{1F415}" } }] }] };
const MB = 1024 * 1024;

const hashOf = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");
const bytesOf = (text) => Buffer.byteLength(text, "utf8");
/** Splits a text into `count` pieces on code point boundaries, as the editor must. */
const split = (text, count) => {
  const points = Array.from(text);
  const size = Math.ceil(points.length / count);
  return Array.from({ length: count }, (_, i) => points.slice(i * size, (i + 1) * size).join(""));
};
const plan = (text, count) => ({ pieces: split(text, count), declared: { parts: count, bytes: bytesOf(text), hash: hashOf(text) } });

let root;
let db;
let calls;
let nextAnswer;
let clock;
const saved = {};

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "builder-parts-test-"));
});

beforeEach(() => {
  calls = [];
  nextAnswer = { status: "1", code: 200, type: "builder_ok", message: "Saved.", data: { draft_token: "1.2" } };
  clock = Date.parse("2026-12-09T08:00:00Z");
  parts.__setPartsDirForTests(root);
  parts.__setClockForTests(() => clock);
  parts.__setLimitsForTests(null);
  Object.assign(saved, { saveDraft: versions.saveDraft, query: sequelize.query, transaction: sequelize.transaction, check: laravel.checkEmailPassword });
  versions.saveDraft = async (...args) => {
    calls.push(args);
    return typeof nextAnswer === "function" ? nextAnswer(...args) : nextAnswer;
  };
  sequelize.query = async () => [[], []];
  sequelize.transaction = async (work) => (typeof work === "function" ? work({ fake: true }) : { commit: async () => {}, rollback: async () => {} });
  db = fakeDb.install({ Roll: ROLES, ModuleAction: [], RollAction: [], User: [person(1, 1), person(2, 1), person(5, 9)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});

afterEach(async () => {
  // Everything a test left waiting is cleared by the module's own expiry, never by hand.
  clock += 24 * 60 * 60 * 1000;
  await parts.sweep();
  parts.__setPartsDirForTests(null);
  parts.__setClockForTests(null);
  db.restore();
  versions.saveDraft = saved.saveDraft;
  sequelize.query = saved.query;
  sequelize.transaction = saved.transaction;
  laravel.checkEmailPassword = saved.check;
});

const as = async (id) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  const auth = (r) => r.set("Authorization", `Bearer ${token}`);
  return { get: (url) => auth(request(app).get(url)), post: (url) => auth(request(app).post(url)), put: (url) => auth(request(app).put(url)), delete: (url) => auth(request(app).delete(url)) };
};
/** Starts an upload and sends the pieces (all of them unless `only` names some), answering the upload id. */
const upload = async (client, base, { pieces, declared }, only = null) => {
  const started = await client.post(`${base}/draft/parts`).send(declared);
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const id = started.body.data.upload_id;
  for (const [index, text] of pieces.entries()) {
    if (only && !only.includes(index)) continue;
    const sent = await client.put(`${base}/draft/parts/${id}/${index}`).send({ text });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
  }
  return id;
};
const uploadsOnDisk = () => fs.readdirSync(root).filter((name) => /^[0-9a-f]{32}/.test(name));

test("P2.1b: signed out answers 401 and a role without the page builder 403 on every parts route; each asks for builder.edit", async () => {
  const id = "0".repeat(32);
  const routes = [
    ["post", `${URL}/draft/parts`, { parts: 2, bytes: 10, hash: "a".repeat(64) }, "/:kind/:key/draft/parts"],
    ["get", `${URL}/draft/parts/${id}`, null, "/:kind/:key/draft/parts/:upload"],
    ["put", `${URL}/draft/parts/${id}/0`, { text: "{" }, "/:kind/:key/draft/parts/:upload/:index"],
    ["post", `${URL}/draft/parts/${id}/finish`, { draft_token: "none" }, "/:kind/:key/draft/parts/:upload/finish"],
    ["delete", `${URL}/draft/parts/${id}`, null, "/:kind/:key/draft/parts/:upload"],
  ];
  const other = await as(5);
  for (const [method, url, body, routePath] of routes) {
    const anonymous = request(app)[method](url);
    assert.equal((await (body ? anonymous.send(body) : anonymous)).status, 401, `${method} ${url}`);
    const refused = await (body ? other[method](url).send(body) : other[method](url));
    assert.deepEqual({ status: refused.status, type: refused.body.type }, { status: 403, type: "permission" }, `${method} ${url}`);
    const layer = builderRoutes.stack.find((l) => l.route && l.route.path === routePath && l.route.methods[method]);
    assert.ok(layer, `${method} ${routePath}`);
    for (const held of ["builder.view", "builder.edit", "builder.publish"]) {
      let passed = false;
      const res = { status: () => res, json: () => res };
      layer.route.stack[0].handle({ admin: { permissions: [held] } }, res, () => {
        passed = true;
      });
      assert.equal(passed, held === "builder.edit", `${method} ${routePath} with only ${held}`);
    }
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(uploadsOnDisk(), []);
});

test("P2.1b: a page larger than one request arrives in parts and is saved once, as one draft, through the same save", async () => {
  const admin = await as(1);
  const definition = { blocks: [], note: "x".repeat(9 * MB) };
  const text = JSON.stringify(definition);
  assert.ok(bytesOf(text) > 8 * MB, "larger than one request may carry");
  const started = await admin.post(`${COMPONENT}/draft/parts`).send({ parts: 3, bytes: bytesOf(text), hash: hashOf(text) });
  assert.deepEqual(
    { status: started.status, type: started.body.type, parts: started.body.data.parts, part_bytes: started.body.data.part_bytes, expires_at: started.body.data.expires_at },
    { status: 200, type: "draft_parts", parts: 3, part_bytes: 4 * MB, expires_at: "2026-12-09T08:30:00.000Z" },
  );
  const id = started.body.data.upload_id;
  assert.match(id, /^[0-9a-f]{32}$/);
  const pieces = split(text, 3);
  // In any order.
  for (const index of [2, 0]) {
    const sent = await admin.put(`${COMPONENT}/draft/parts/${id}/${index}`).send({ text: pieces[index] });
    assert.equal(sent.status, 200);
  }
  const waiting = await admin.get(`${COMPONENT}/draft/parts/${id}`);
  assert.deepEqual({ status: waiting.status, received: waiting.body.data.received, missing: waiting.body.data.missing }, { status: 200, received: [0, 2], missing: [1] });
  assert.equal(calls.length, 0, "nothing is saved while a part is missing");
  await admin.put(`${COMPONENT}/draft/parts/${id}/1`).send({ text: pieces[1] });
  const done = await admin.post(`${COMPONENT}/draft/parts/${id}/finish`).send({ draft_token: "none", note: "Big one", name: "Price card" });
  assert.deepEqual({ status: done.status, type: done.body.type, data: done.body.data }, { status: 200, type: "builder_ok", data: { draft_token: "1.2" } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][0], { kind: "component", key: "price_card", name: "Price card", slug: "", contentType: "definition" });
  assert.deepEqual(calls[0][1], { draft_token: "none", note: "Big one", content: definition });
  assert.equal(calls[0][2].id, 1);
  assert.equal((await admin.get(`${COMPONENT}/draft/parts/${id}`)).status, 404, "a saved upload is gone");
  assert.deepEqual(uploadsOnDisk(), []);
});

test("P2.1b: blocks sent in parts get the same check as PUT draft: cleaned on the way in, refused with their place", async () => {
  const admin = await as(1);
  const page = { sections: [{ id: "s1", type: "section", v: 1, props: {}, blocks: [{ id: "b1", type: "rich_text", v: 1, props: { html: "<p>Hi<script>x</script></p>" } }] }] };
  const id = await upload(admin, URL, plan(JSON.stringify(page), 2));
  const done = await admin.post(`${URL}/draft/parts/${id}/finish`).send({ draft_token: "none", slug: "dog-parks" });
  assert.equal(done.status, 200);
  assert.equal(calls[0][0].slug, "dog-parks");
  assert.equal(JSON.stringify(calls[0][1].content).includes("<script>"), false, "stored cleaned");
  assert.ok(Array.isArray(done.body.data.cleaned) && done.body.data.cleaned.length > 0, "the answer names what was cleaned");
  const bad = { sections: [{ id: "s1", type: "section", v: 1, props: {}, blocks: [{ id: "b1", type: "no_such_block", v: 1, props: {} }] }] };
  const badId = await upload(admin, URL, plan(JSON.stringify(bad), 2));
  const refused = await admin.post(`${URL}/draft/parts/${badId}/finish`).send({ draft_token: "1.2" });
  assert.deepEqual({ status: refused.status, type: refused.body.type, field: refused.body.data.field }, { status: 400, type: "blocks_invalid", field: "sections[0].blocks[0]" });
  assert.equal(calls.length, 1, "a refused page never reaches the engine");
});

test("P2.1b: an upload belongs to the admin who started it and to its entry; anything else is not found", async () => {
  const admin = await as(1);
  const colleague = await as(2);
  const { pieces, declared } = plan(JSON.stringify(PAGE), 2);
  const id = await upload(admin, URL, { pieces, declared }, [0]);
  for (const [client, base] of [[colleague, URL], [admin, "/api/builder/page/other"], [admin, "/api/builder/template/parks"]]) {
    for (const [method, url, body] of [
      ["get", `${base}/draft/parts/${id}`],
      ["put", `${base}/draft/parts/${id}/1`, { text: pieces[1] }],
      ["post", `${base}/draft/parts/${id}/finish`, { draft_token: "none" }],
      ["delete", `${base}/draft/parts/${id}`],
    ]) {
      const result = await (body ? client[method](url).send(body) : client[method](url));
      assert.deepEqual({ status: result.status, type: result.body.type }, { status: 404, type: "parts_not_found" }, `${method} ${url}`);
    }
  }
  const mine = await admin.get(`${URL}/draft/parts/${id}`);
  assert.deepEqual(mine.body.data.received, [0], "nothing the others tried reached it");
  assert.equal(calls.length, 0);
  for (const bad of ["0".repeat(31), "G".repeat(32), "../../etc", `${id}.claimed`]) {
    const result = await admin.get(`${URL}/draft/parts/${encodeURIComponent(bad)}`);
    assert.deepEqual({ status: result.status, type: result.body.type, field: result.body.data.field }, { status: 400, type: "validation", field: "upload" }, bad);
  }
});

test("P2.1b: a part sent again replaces itself; parts found missing at finish can still be sent; damaged parts end the upload", async () => {
  const admin = await as(1);
  const { pieces, declared } = plan(JSON.stringify(PAGE), 3);
  const id = await upload(admin, URL, { pieces, declared }, [0, 2]);
  await admin.put(`${URL}/draft/parts/${id}/2`).send({ text: pieces[2] });
  const early = await admin.post(`${URL}/draft/parts/${id}/finish`).send({ draft_token: "none" });
  assert.deepEqual({ status: early.status, type: early.body.type, missing: early.body.data.missing }, { status: 409, type: "parts_incomplete", missing: [1] });
  assert.equal(calls.length, 0);
  await admin.put(`${URL}/draft/parts/${id}/1`).send({ text: pieces[1] });
  assert.equal((await admin.post(`${URL}/draft/parts/${id}/finish`).send({ draft_token: "none" })).status, 200);
  assert.deepEqual(calls[0][1].content, PAGE);

  const damaged = plan(JSON.stringify(PAGE), 2);
  const damagedId = await upload(admin, URL, damaged);
  await admin.put(`${URL}/draft/parts/${damagedId}/1`).send({ text: damaged.pieces[1].replace("Parks", "Barks") });
  const refused = await admin.post(`${URL}/draft/parts/${damagedId}/finish`).send({ draft_token: "1.2" });
  assert.deepEqual({ status: refused.status, type: refused.body.type }, { status: 400, type: "parts_damaged" });
  assert.equal((await admin.get(`${URL}/draft/parts/${damagedId}`)).status, 404, "damaged parts can never make the page: start again");
  assert.equal(calls.length, 1);
});

test("P2.1b: the whole must be one JSON object, as PUT draft requires", async () => {
  const admin = await as(1);
  for (const [text, type] of [["[1,2,3]", "validation"], ['"just text"', "validation"], ['{"sections":', "not_json"]]) {
    const id = await upload(admin, URL, plan(text, 1));
    const refused = await admin.post(`${URL}/draft/parts/${id}/finish`).send({ draft_token: "none" });
    assert.deepEqual({ status: refused.status, type: refused.body.type }, { status: 400, type }, text);
    if (type === "validation") assert.deepEqual({ field: refused.body.data.field, message: refused.body.message }, { field: "content", message: "Send the content as one JSON object." });
  }
  assert.equal(calls.length, 0);
});

test("P2.1b: a refused save keeps the parts, so the editor can finish again without sending the page again", async () => {
  const admin = await as(1);
  nextAnswer = { status: "0", code: 409, type: "draft_conflict", message: "Someone else saved this page. Open it again.", data: { draft_token: "1.3" } };
  const id = await upload(admin, URL, plan(JSON.stringify(PAGE), 2));
  clock += 29 * 60 * 1000;
  const stale = await admin.post(`${URL}/draft/parts/${id}/finish`).send({ draft_token: "1.1" });
  assert.deepEqual({ status: stale.status, type: stale.body.type }, { status: 409, type: "draft_conflict" });
  // Its 30 minutes start again from the refused save.
  clock += 29 * 60 * 1000;
  nextAnswer = { status: "1", code: 200, type: "builder_ok", message: "Saved.", data: { draft_token: "1.4" } };
  const again = await admin.post(`${URL}/draft/parts/${id}/finish`).send({ draft_token: "1.3" });
  assert.equal(again.status, 200);
  assert.deepEqual(calls.map((args) => args[1].draft_token), ["1.1", "1.3"]);
  assert.deepEqual(uploadsOnDisk(), []);
});

test("P2.1b: finishing twice at the same moment saves once; the second is told it is already being finished", { timeout: 20000 }, async () => {
  const admin = await as(1);
  let release;
  let entered;
  const inside = new Promise((resolve) => {
    entered = resolve;
  });
  nextAnswer = () => {
    entered();
    return new Promise((resolve) => {
      release = () => resolve({ status: "1", code: 200, type: "builder_ok", message: "Saved.", data: { draft_token: "1.2" } });
    });
  };
  const id = await upload(admin, URL, plan(JSON.stringify(PAGE), 2));
  const first = admin.post(`${URL}/draft/parts/${id}/finish`).send({ draft_token: "none" }).then((r) => r);
  await inside;
  const second = await admin.post(`${URL}/draft/parts/${id}/finish`).send({ draft_token: "none" });
  assert.deepEqual({ status: second.status, type: second.body.type }, { status: 409, type: "parts_busy" });
  const stranger = await (await as(2)).get(`${URL}/draft/parts/${id}`);
  assert.deepEqual({ status: stranger.status, type: stranger.body.type }, { status: 404, type: "parts_not_found" }, "to anyone else it does not exist");
  const part = await admin.put(`${URL}/draft/parts/${id}/0`).send({ text: "{" });
  assert.deepEqual({ status: part.status, type: part.body.type }, { status: 409, type: "parts_busy" }, "no part can change while it is being saved");
  release();
  assert.equal((await first).status, 200);
  assert.equal(calls.length, 1);
  assert.equal((await admin.post(`${URL}/draft/parts/${id}/finish`).send({ draft_token: "none" })).status, 404);
});

test("P2.1b: what an upload declares is checked: parts, size and fingerprint; each field is named", async () => {
  const admin = await as(1);
  const hash = "a".repeat(64);
  const good = { parts: 3, bytes: 9 * MB, hash };
  assert.equal((await admin.post(`${URL}/draft/parts`).send(good)).status, 200);
  for (const [body, field] of [
    [{ ...good, parts: 0 }, "parts"],
    [{ ...good, parts: 201 }, "parts"],
    [{ ...good, parts: 1.5 }, "parts"],
    [{ ...good, bytes: 0 }, "bytes"],
    [{ ...good, bytes: 12 * MB + 1 }, "bytes"],
    [{ ...good, hash: "A".repeat(64) }, "hash"],
    [{ ...good, hash: "a".repeat(63) }, "hash"],
    [{ parts: 3, bytes: 9 * MB }, "hash"],
    [{ ...good, extra: 1 }, "extra"],
    // 9 MB can't fit in two parts of 4 MB; and every part must hold something.
    [{ ...good, parts: 2 }, "parts"],
    [{ parts: 5, bytes: 4, hash }, "parts"],
  ]) {
    const result = await admin.post(`${URL}/draft/parts`).send(body);
    assert.deepEqual({ status: result.status, type: result.body.type, field: result.body.data && result.body.data.field }, { status: 400, type: "validation", field }, JSON.stringify(body));
  }
  // Three more uploads for one admin: the per-admin cap is its own test below.
  parts.__setLimitsForTests({ perAdmin: 10, total: 20 });
  for (const [parts, bytes] of [[1, 1], [200, 12 * MB], [3, 12 * MB]]) {
    assert.equal((await admin.post(`/api/builder/page/edge-${parts}/draft/parts`).send({ parts, bytes, hash })).status, 200, `${parts} parts, ${bytes} bytes`);
  }
});

test("P2.1b: a part is up to 4 MB, has its place in the upload, and the parts can never be larger than the page declared", async () => {
  const admin = await as(1);
  const roomy = (await admin.post("/api/builder/page/roomy/draft/parts").send({ parts: 3, bytes: 12 * MB, hash: "b".repeat(64) })).body.data.upload_id;
  const big = await admin.put(`/api/builder/page/roomy/draft/parts/${roomy}/0`).send({ text: "\u00e9".repeat(2 * MB + 1) });
  assert.deepEqual({ status: big.status, field: big.body.data.field, message: big.body.message }, { status: 400, field: "text", message: "A part can be up to 4 MB." }, "counted in bytes, whatever the page's size");
  const started = await admin.post(`${URL}/draft/parts`).send({ parts: 3, bytes: 4 * MB + 10, hash: "b".repeat(64) });
  const id = started.body.data.upload_id;
  // 4 MB of two-byte letters, then one more: counted in bytes, not characters.
  assert.equal((await admin.put(`${URL}/draft/parts/${id}/0`).send({ text: "é".repeat(2 * MB) })).status, 200);
  const over = await admin.put(`${URL}/draft/parts/${id}/1`).send({ text: "é".repeat(2 * MB + 1) });
  assert.deepEqual({ status: over.status, field: over.body.data.field }, { status: 400, field: "text" });
  for (const [index, text, field] of [[3, "x", "index"], [200, "x", "index"], ["one", "x", "index"], [1, "", "text"], [1, 7, "text"]]) {
    const result = await admin.put(`${URL}/draft/parts/${id}/${index}`).send({ text });
    assert.deepEqual({ status: result.status, type: result.body.type, field: result.body.data.field }, { status: 400, type: "validation", field }, `${index} ${text}`);
  }
  // Part 1 may hold the 10 bytes left; part 2 can't add more on top.
  assert.equal((await admin.put(`${URL}/draft/parts/${id}/1`).send({ text: "0123456789" })).status, 200);
  const extra = await admin.put(`${URL}/draft/parts/${id}/2`).send({ text: "x" });
  assert.deepEqual({ status: extra.status, type: extra.body.type, field: extra.body.data.field }, { status: 400, type: "validation", field: "text" });
  // Sending part 1 again, smaller, is allowed: it replaces itself.
  assert.equal((await admin.put(`${URL}/draft/parts/${id}/1`).send({ text: "01234" })).status, 200);
  assert.equal((await admin.put(`${URL}/draft/parts/${id}/2`).send({ text: "x" })).status, 200);
});

test("P2.1b: three uploads may wait for an admin and twenty in all; a new one for the same entry replaces the old", async () => {
  const admin = await as(1);
  const colleague = await as(2);
  const body = { parts: 2, bytes: 100, hash: "c".repeat(64) };
  const ids = [];
  for (const key of ["a", "b", "c"]) ids.push((await admin.post(`/api/builder/page/${key}/draft/parts`).send(body)).body.data.upload_id);
  const fourth = await admin.post("/api/builder/page/d/draft/parts").send(body);
  assert.deepEqual({ status: fourth.status, type: fourth.body.type }, { status: 429, type: "parts_limit" });
  const replaced = await admin.post("/api/builder/page/a/draft/parts").send(body);
  assert.equal(replaced.status, 200, "the same entry again replaces its old upload");
  assert.equal((await admin.get(`/api/builder/page/a/draft/parts/${ids[0]}`)).status, 404);
  assert.equal(uploadsOnDisk().length, 3);
  assert.equal((await colleague.post("/api/builder/page/a/draft/parts").send(body)).status, 200, "another admin has their own three");
  parts.__setLimitsForTests({ perAdmin: 3, total: 4 });
  const full = await colleague.post("/api/builder/page/e/draft/parts").send(body);
  assert.deepEqual({ status: full.status, type: full.body.type }, { status: 503, type: "parts_full" });
  assert.equal(uploadsOnDisk().length, 4);
});

test("P2.1b: an upload waits 30 minutes after its last part; then it is gone, and the next start clears it from the disk", async () => {
  const admin = await as(1);
  const { pieces, declared } = plan(JSON.stringify(PAGE), 2);
  const id = await upload(admin, URL, { pieces, declared }, [0]);
  clock += 29 * 60 * 1000;
  const kept = await admin.get(`${URL}/draft/parts/${id}`);
  assert.equal(kept.status, 200);
  await admin.put(`${URL}/draft/parts/${id}/1`).send({ text: pieces[1] });
  assert.equal((await admin.get(`${URL}/draft/parts/${id}`)).body.data.expires_at, new Date(clock + 30 * 60 * 1000).toISOString(), "a part moves the time on");
  clock += 30 * 60 * 1000 + 1;
  for (const [method, url, body] of [["get", `${URL}/draft/parts/${id}`], ["post", `${URL}/draft/parts/${id}/finish`, { draft_token: "none" }]]) {
    const result = await (body ? admin[method](url).send(body) : admin[method](url));
    assert.deepEqual({ status: result.status, type: result.body.type }, { status: 404, type: "parts_not_found" }, method);
  }
  assert.equal(uploadsOnDisk().length, 1, "still on the disk until something clears it");
  await admin.post("/api/builder/page/other/draft/parts").send({ parts: 2, bytes: 100, hash: "d".repeat(64) });
  assert.equal(uploadsOnDisk().includes(id), false, "a start clears what has run out of time");
  assert.equal(calls.length, 0);
});

test("P2.1b: a cancelled upload is gone; cancelling it again is not found", async () => {
  const admin = await as(1);
  const id = await upload(admin, URL, plan(JSON.stringify(PAGE), 2), [0]);
  const cancelled = await admin.delete(`${URL}/draft/parts/${id}`);
  assert.deepEqual({ status: cancelled.status, type: cancelled.body.type, id: cancelled.body.data.upload_id }, { status: 200, type: "draft_parts", id });
  assert.deepEqual(uploadsOnDisk(), []);
  assert.equal((await admin.delete(`${URL}/draft/parts/${id}`)).status, 404);
});

test("P2.1b: a problem on the server's disk answers 500 and never shows the folder", async (t) => {
  const admin = await as(1);
  const blocked = path.join(root, "not-a-folder");
  fs.writeFileSync(blocked, "a file where the folder should be");
  parts.__setPartsDirForTests(blocked);
  t.mock.method(console, "error", () => {});
  const result = await admin.post(`${URL}/draft/parts`).send({ parts: 2, bytes: 100, hash: "e".repeat(64) });
  assert.equal(result.status, 500);
  const text = JSON.stringify(result.body);
  for (const leak of [root, "not-a-folder", "ENOTDIR", "EEXIST", "ENOENT"]) assert.equal(text.includes(leak), false, leak);
  parts.__setPartsDirForTests(root);
});

test("P2.1b: the clearing only ever touches folders named like an upload", async () => {
  const admin = await as(1);
  fs.mkdirSync(path.join(root, "keep-this-folder"), { recursive: true });
  fs.writeFileSync(path.join(root, "keep-this-folder", "a.txt"), "kept");
  fs.writeFileSync(path.join(root, "keep-this-file.json"), "{}");
  fs.mkdirSync(path.join(root, `${"f".repeat(32)}-copy`), { recursive: true });
  clock += 24 * 60 * 60 * 1000;
  assert.equal((await admin.post(`${URL}/draft/parts`).send({ parts: 2, bytes: 100, hash: "f".repeat(64) })).status, 200);
  for (const name of ["keep-this-folder/a.txt", "keep-this-file.json", `${"f".repeat(32)}-copy`]) assert.ok(fs.existsSync(path.join(root, name)), name);
});

test("P2.1b: finishing carries the draft's own fields, checked as PUT draft checks them; nothing is saved when one is wrong", async () => {
  const admin = await as(1);
  const id = await upload(admin, URL, plan(JSON.stringify(PAGE), 2));
  for (const [body, field] of [
    [{}, "draft_token"],
    [{ draft_token: "1" }, "draft_token"],
    [{ draft_token: "none", note: "<b>" }, "note"],
    [{ draft_token: "none", name: "x".repeat(501) }, "name"],
    [{ draft_token: "none", slug: "/parks" }, "slug"],
    [{ draft_token: "none", content: PAGE }, "content"],
  ]) {
    const result = await admin.post(`${URL}/draft/parts/${id}/finish`).send(body);
    assert.deepEqual({ status: result.status, type: result.body.type, field: result.body.data.field }, { status: 400, type: "validation", field }, JSON.stringify(body).slice(0, 60));
  }
  assert.equal(calls.length, 0);
  assert.equal((await admin.get(`${URL}/draft/parts/${id}`)).body.data.missing.length, 0, "the parts are still there to finish");
});

test("P2.1b: an upload being finished on the edge of its 30 minutes is not cleared by another admin's start while it is saved", async () => {
  const admin = await as(1);
  const id = await upload(admin, URL, plan(JSON.stringify(PAGE), 2));
  clock += 30 * 60 * 1000 - 1;
  nextAnswer = async () => {
    // The save takes a moment; meanwhile the 30 minutes pass and a colleague starts a save, which clears expired uploads.
    clock += 2;
    assert.equal((await (await as(2)).post(`${URL}/draft/parts`).send({ parts: 1, bytes: 10, hash: "c".repeat(64) })).status, 200);
    return { status: "0", code: 409, type: "draft_conflict", message: "Someone else saved this page. Open it again.", data: { draft_token: "1.3" } };
  };
  const refused = await admin.post(`${URL}/draft/parts/${id}/finish`).send({ draft_token: "1.1" });
  assert.deepEqual({ status: refused.status, type: refused.body.type }, { status: 409, type: "draft_conflict" });
  const after = await admin.get(`${URL}/draft/parts/${id}`);
  assert.deepEqual({ status: after.status, missing: after.body.data.missing }, { status: 200, missing: [] }, "the parts are still there to finish again");
});
