const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const request = require("supertest");
const { createHash } = require("node:crypto");
const PDFDocument = require("pdfkit");
const routes = require("../src/modules/pages/pages.routes");
const { sequelize } = require("../src/bootstrap/database");
const session = require("../src/modules/auth/auth.session");
const log = require("../src/helpers/log.helper");
const s3 = require("../src/services/s3.service");

const app = express().use(express.json()).use("/api/pages", routes);
const items = "/api/pages/brochure/items";
let permissions, rows, events, valid, concurrent, offline;

/**
 * Creates a synthetic document without relying on a hosted file.
 * @returns {Promise<Buffer>} A one-page PDF.
 */
async function document() {
  const pdf = new PDFDocument();
  const chunks = [];
  pdf.on("data", chunk => chunks.push(chunk));
  const result = new Promise(resolve => pdf.on("end", () => resolve(Buffer.concat(chunks))));
  pdf.text("SniffSpace brochure rehearsal");
  pdf.end();
  return result;
}

beforeEach(async t => {
  valid = await document();
  permissions = ["pages.view", "pages.edit"];
  rows = [{ id: 5, name: "Existing", file_name: "prior.pdf", thumbimage: null, size: 2097152, no_of_downloads: "19" }];
  events = [];
  concurrent = offline = false;
  t.mock.method(session, "resolveSession", async () => ({ ok: true, admin: { id: 13, permissions }, user: { id: 13 } }));
  t.mock.method(log, "writeActivity", async event => { events.push(event); });
  t.mock.method(s3, "publicUrl", key => "https://media.example.test/" + key);
  t.mock.method(s3, "putObjects", async files => offline ? { error: "private value" } : { urls: files.map(f => s3.publicUrl(f.key)) });
  t.mock.method(sequelize, "query", async (sql, { replacements: v }) => {
    if (sql.startsWith("SELECT")) return rows.map(row => ({ ...row, size_text: String(row.size) }));
    assert.ok(!sql.includes("19") && !sql.includes("prior.pdf"));
    if (concurrent) return [0, 0];
    const previous = rows.find(row => row.id === v.id);
    if (sql.includes("INTO dtm_configuration") || sql.startsWith("UPDATE dtm_configuration")) {
      previous.visibility = v.visibility;
      previous.marker_id = 3;
      return [3, 1];
    }
    const fields = { name: v.title, file_name: v.pdf, size: v.bytes, thumbimage: v.image };
    if (previous) Object.assign(previous, fields);
    else rows.push({ ...fields, id: 6, no_of_downloads: "0" });
    return [6, 1];
  });
});

const auth = req => req.set("Authorization", "Bearer synthetic");
const list = async () => (await auth(request(app).get(items)).expect(200)).body.data;
const visibility = (revision, archived, id = 5) => auth(request(app).put(items + "/" + id + "/visibility")).send({ revision, archived });
const upload = (file = valid, filename = "Guide.pdf", type = "application/pdf", revision) => {
  const req = auth(revision ? request(app).put(items + "/5").field("revision", revision) : request(app).post(items));
  return req.field("title", "New guide").field("image", "").attach("file", file, { filename, contentType: type });
};

test("PDF publication derives the public address and byte count from the accepted document", async () => {
  const reply = await upload().expect(200);
  const row = reply.body.data.rows[1];
  assert.match(row.download_url, /^https:\/\/media\.example\.test\/brochures\/[a-f0-9]{64}\.pdf$/);
  assert.equal(rows[1].size, valid.length);
  const [object] = s3.putObjects.mock.calls[0].arguments[0];
  assert.equal(object.contentType, "application/pdf");
  assert.deepEqual(object.body, valid);
  await upload().expect(409);
  assert.equal(s3.putObjects.mock.callCount(), 1);
  assert.equal(rows.length, 2);
  assert.equal(events.length, 1);
  assert.ok(!JSON.stringify(events).includes(row.download_url));
});

test("PDF replacement keeps its ID and counter and refuses stale or malformed requests before upload", async () => {
  const { revision } = (await list()).rows[0];
  await upload(valid, "Guide.PDF", "application/pdf", revision).expect(200);
  assert.equal(rows[0].no_of_downloads, "19");
  assert.equal(rows[0].size, valid.length);
  await upload(valid, "Guide.pdf", "application/pdf", revision).expect(409);
  await auth(request(app).post(items)).field("title", "No PDF").expect(400);
  await upload().field("download_url", "https://example.test/other.pdf").expect(400);
  assert.equal(s3.putObjects.mock.callCount(), 1);
});

test("PDF validation rejects incorrect, truncated, oversized and interactive files without storage", async () => {
  for (const args of [
    [Buffer.from("not a PDF")], [valid.subarray(0, -10)], [valid, "run.exe.pdf"],
    [valid, "guide.txt"], [valid, "guide.pdf", "text/plain"], [Buffer.alloc(10 * 1024 * 1024 + 1)],
    [Buffer.from(valid.toString("latin1").replace("/Catalog", "/Catalog /Java#53cript"), "latin1")],
    [Buffer.from("%PDF-1.4\n%%EOF")],
  ]) await upload(...args).expect(400);
  assert.equal(s3.putObjects.mock.callCount(), 0);
  assert.equal(events.length, 0);
});

test("PDF checks leave picture bytes alone and accept the 10 MB limit exactly", async () => {
  const at = valid.indexOf("stream\n") + "stream\n".length;
  const sample = Buffer.from(valid);
  sample.write("/JS ", at, "latin1");
  await upload(sample).expect(200);
  for (const length of [10 * 1024 * 1024 - 1, 10 * 1024 * 1024]) {
    const end = valid.lastIndexOf("startxref");
    const padded = Buffer.concat([valid.subarray(0, end), Buffer.alloc(length - valid.length, 32), valid.subarray(end)]);
    await upload(padded).expect(200);
    assert.equal(rows.at(-1).size, length);
  }
});

test("storage failure does not publish or reveal an internal reason", async () => {
  offline = true;
  const result = await upload().expect(503);
  assert.ok(!result.text.includes("private value"));
  assert.equal(rows.length, 1);
  assert.equal(events.length, 0);
});

test("archive and restore preserve the original and invalidate previous editing sessions", async () => {
  const before = (await list()).rows[0];
  const hidden = (await visibility(before.revision, true).expect(200)).body.data;
  assert.deepEqual(hidden.rows, []);
  assert.equal(hidden.archived[0].id, 5);
  await visibility(before.revision, true).expect(409);
  await upload(valid, "guide.pdf", "application/pdf", hidden.archived[0].revision).expect(409);
  await visibility(hidden.archived[0].revision, true).expect(409);
  const back = (await visibility(hidden.archived[0].revision, false).expect(200)).body.data;
  assert.deepEqual(back.archived, []);
  assert.equal(back.rows[0].download_url, "prior.pdf");
  assert.notEqual(back.rows[0].revision, before.revision);
  assert.equal(rows[0].no_of_downloads, "19");
  assert.equal(events.length, 2);
  assert.equal(s3.putObjects.mock.callCount(), 0);
});

test("an editor opened before rollout keeps its revision while the original row remains unchanged", async () => {
  const previous = createHash("sha256").update(JSON.stringify([5, "Existing", "prior.pdf", null, 2097152])).digest("hex");
  assert.equal((await list()).rows[0].revision, previous);
});

test("editing just the title of a historic duplicate leaves the shared document in place", async () => {
  rows.push({ ...rows[0], id: 7, name: "Duplicate" });
  const { id, ...record } = (await list()).rows[0];
  await auth(request(app).put(items + "/" + id)).send({ ...record, title: "Corrected title" }).expect(200);
  assert.equal(rows[0].name, "Corrected title");
  assert.equal(rows[1].name, "Duplicate");
  assert.equal(rows[1].file_name, rows[0].file_name);
});

test("archive rejects stale reads, invalid IDs and races without changing the public catalogue", async () => {
  const { revision } = (await list()).rows[0];
  await visibility(revision, true, 0).expect(400);
  await visibility(revision, true, 404).expect(404);
  await visibility(revision, "maybe").expect(400);
  await visibility(revision, false).expect(409);
  concurrent = true;
  await visibility(revision, true).expect(409);
  assert.equal((await list()).rows.length, 1);
  assert.equal(events.length, 0);
});

test("view-only staff cannot upload, archive or restore", async () => {
  permissions = ["pages.view"];
  await request(app).put(items + "/5/visibility").expect(401);
  await visibility("a".repeat(64), true).expect(403);
  await visibility("a".repeat(64), false).expect(403);
  await upload().expect(403);
  assert.equal(sequelize.query.mock.callCount(), 0);
  assert.equal(s3.putObjects.mock.callCount(), 0);
});

test("revision guards compare Latin-1 brochure fields and UTF-8 bind parameters in one encoding", async () => {
  rows[0].name = "Caf\u00e9 day";
  const { revision } = (await list()).rows[0];
  await visibility(revision, true).expect(200);
  const [sql, { replacements }] = sequelize.query.mock.calls.find(call => call.arguments[0].startsWith("INSERT")).arguments;
  assert.equal(replacements.previousName, rows[0].name);
  for (const column of ["name", "file_name", "thumbimage"]) assert.ok(sql.includes("BINARY CONVERT(b." + column + " USING utf8mb4)"));
});
