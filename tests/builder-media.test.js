// Page builder P2.1g (10 December 2026), design section 11 and scenarios PI1 to PI6: the media library
// (dtm_page_media, files in the S3 bucket). /api/builder/media in node-admin.
// What this file proves:
//   1. an upload is checked by its content, never its name: JPEG, PNG, WebP and GIF pictures up to 15 MB and PDFs
//      up to 25 MB; SVG is refused (D12); anything else, a damaged picture, a dangerous name or too many pixels is
//      refused, and nothing reaches S3 or the table (PI1, PI2, PI3);
//   2. a picture is turned upright, loses its camera and location data (PI4), becomes WebP and gets copies 320 to
//      1920 wide, never wider than it is; an animated GIF stays animated; every file gets a new name under
//      page-builder/<Sydney year>/<month>/;
//   3. S3 not set up, a storage address the block checker would refuse, S3 failing part-way, the table busy or
//      failing: a clear message, no row, and the copies already stored are taken away again (PI5);
//   4. the same file twice, one after the other or at the same moment: the library's copy is offered and only one
//      row is kept (PI6);
//   5. the library: a page at a time, newest first through idx_page_media_library, sorts and a literal search;
//      alt text and title; hide and show (files stay, so pages and old versions keep their pictures); where used;
//   6. the routes: builder.view to read, builder.edit to upload and describe, builder.publish to hide and show.
// Nothing here reaches a database or S3: the SQL is answered in memory and the S3 client is a stand-in.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const request = require("supertest");
const sharp = require("sharp");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const log = require("../src/helpers/log.helper");
const s3 = require("../src/services/s3.service");
const { sequelize } = require("../src/bootstrap/database");
const media = require("../src/modules/builder/builder.media");
const v = require("../src/modules/builder/builder.validator");
const builderRoutes = require("../src/modules/builder/builder.routes");
const fakeDb = require("./_fake-db");

const { SQL } = media;
const NOW = new Date("2026-12-10T00:00:00Z"); // 11:00:00 in Sydney (daylight saving)
const SYDNEY_NOW = "2026-12-10 11:00:00";
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const at = { now: NOW, makeId: () => ID };
const ADMIN = { id: 1, user: { id: 1 } };
const CDN = "https://cdn.example.test";
const ENV = { AWS_S3_BUCKET: "bucket", AWS_REGION: "ap-southeast-2", AWS_S3_PUBLIC_BASE_URL: CDN, BUILDER_MEDIA_ORIGINS: CDN };

let rows;
let pages;
let nextId;
let logged;
let lockFree;
let s3Calls;
let failPutAt;
let failInsert;
let hashReads;
let raceRow;
let listCalls;
let writes;
const saved = {};

const sha = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
const affected = (n) => [{ affectedRows: n }, { affectedRows: n }];
const unescape = (pattern) => pattern.replace(/^%|%$/g, "").replace(/!(.)/g, "$1");

/** The stand-in database: dtm_page_media, dtm_page for where-used, and the named lock, kept in memory. */
function runSql(sql, r) {
  switch (sql) {
    case "SELECT GET_LOCK(:lockKey, :timeoutSeconds) AS got":
      return [[{ got: lockFree ? 1 : 0 }], []];
    case "SELECT RELEASE_LOCK(:lockKey)":
      return [[{ released: 1 }], []];
    case SQL.BY_ID:
      return [rows.filter((row) => row.id === r.id), []];
    case SQL.BY_HASH:
      hashReads += 1;
      if (raceRow && hashReads > 1) return [[raceRow], []];
      return [rows.filter((row) => row.content_hash === r.hash).sort((a, b) => a.id - b.id), []];
    case SQL.INSERT:
      if (failInsert) throw new Error("connection lost");
      writes.push({ sql: "INSERT", r });
      nextId += 1;
      rows.push({ id: nextId, storage_key: r.key, public_url: r.url, mime_type: r.mime, file_bytes: r.bytes, width: r.width, height: r.height, content_hash: r.hash, sizes: r.sizes, alt_text: r.alt, title: r.title, uploaded_by: r.by, uploaded_date: r.now, deleted_date: null });
      return [nextId, 1];
    case SQL.CHANGE: {
      writes.push({ sql: "CHANGE", r });
      const row = rows.find((x) => x.id === r.id);
      if (row) Object.assign(row, { alt_text: r.alt, title: r.title });
      return affected(row ? 1 : 0);
    }
    case SQL.HIDE: {
      writes.push({ sql: "HIDE", r });
      const row = rows.find((x) => x.id === r.id && x.deleted_date === null);
      if (row) row.deleted_date = r.now;
      return affected(row ? 1 : 0);
    }
    case SQL.SHOW: {
      writes.push({ sql: "SHOW", r });
      const row = rows.find((x) => x.id === r.id && x.deleted_date !== null);
      if (row) row.deleted_date = null;
      return affected(row ? 1 : 0);
    }
    case SQL.USED_MAIN:
      return [pages.filter((p) => p.kind !== "revision" && p.content.includes(unescape(r.pattern))).map((p) => ({ id: p.id, kind: p.kind, entry_key: p.entry_key, name: p.name, deleted_date: p.deleted_date })), []];
    case SQL.USED_VERSIONS: {
      const found = pages.filter((p) => p.kind === "revision" && ["draft", "scheduled"].includes(p.state) && p.content.includes(unescape(r.pattern))).map((p) => {
        const m = pages.find((x) => x.id === p.parent_id);
        return { id: m.id, kind: m.kind, entry_key: m.entry_key, name: m.name, deleted_date: m.deleted_date, state: p.state, version_no: p.version_no };
      });
      return [found, []];
    }
    default:
      if (/^SELECT COUNT\(\*\) AS total FROM dtm_page_media/.test(sql)) {
        listCalls.push({ sql, r });
        return [[{ total: rows.length }], []];
      }
      if (/^SELECT id, storage_key, .* FROM dtm_page_media/.test(sql)) {
        listCalls.push({ sql, r });
        return [rows.slice(), []];
      }
      throw new Error(`unexpected SQL: ${String(sql).slice(0, 120)}`);
  }
}

beforeEach(() => {
  rows = [];
  pages = [];
  nextId = 0;
  logged = [];
  lockFree = true;
  s3Calls = [];
  failPutAt = 0;
  failInsert = false;
  hashReads = 0;
  raceRow = null;
  listCalls = [];
  writes = [];
  saved.env = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  Object.assign(saved, { query: sequelize.query, transaction: sequelize.transaction, write: log.writeActivity });
  sequelize.query = async (sql, options = {}) => runSql(sql, options.replacements || {});
  sequelize.transaction = async () => ({ commit: async () => {}, rollback: async () => {} });
  log.writeActivity = async (entry) => {
    logged.push(entry);
  };
  s3.setClientForTests({
    send: async (command) => {
      const kind = command.constructor.name;
      s3Calls.push({ kind, input: command.input });
      if (kind === "PutObjectCommand" && failPutAt && s3Calls.filter((c) => c.kind === "PutObjectCommand").length === failPutAt) throw Object.assign(new Error("connect ETIMEDOUT"), { name: "TimeoutError" });
      return {};
    },
  });
});
afterEach(() => {
  sequelize.query = saved.query;
  sequelize.transaction = saved.transaction;
  log.writeActivity = saved.write;
  s3.setClientForTests(null);
  for (const [k, value] of Object.entries(saved.env)) {
    if (value === undefined) delete process.env[k];
    else process.env[k] = value;
  }
});

const picture = (width, height, format = "jpeg") => sharp({ create: { width, height, channels: 3, background: "#3a7" } })[format]().toBuffer();
const file = (buffer, originalname = "photo.jpg") => ({ buffer, originalname, size: buffer.length });
const puts = () => s3Calls.filter((c) => c.kind === "PutObjectCommand");
const removed = () => s3Calls.filter((c) => c.kind === "DeleteObjectCommand").map((c) => c.input.Key).sort();
const brief = (answer) => ({ code: answer.code, type: answer.type, message: answer.message });
const nothingStored = () => {
  assert.equal(puts().length, 0, "nothing reached S3");
  assert.equal(writes.length, 0, "nothing was written");
  assert.equal(logged.length, 0, "nothing was logged");
};
const COPY_KEYS = [320, 640, 960, 1280, 1920].map((w) => `page-builder/2026/12/${ID}-${w}.webp`);

test("P2.1g: the copies are 320 to 1920 wide, never wider than the picture itself", () => {
  assert.deepEqual(media.WIDTHS, [320, 640, 960, 1280, 1920]);
  assert.deepEqual(media.widthsFor(2600), [320, 640, 960, 1280, 1920]);
  assert.deepEqual(media.widthsFor(1920), [320, 640, 960, 1280, 1920]);
  assert.deepEqual(media.widthsFor(1919), [320, 640, 960, 1280, 1919]);
  assert.deepEqual(media.widthsFor(700), [320, 640, 700]);
  assert.deepEqual(media.widthsFor(321), [320, 321]);
  assert.deepEqual(media.widthsFor(320), [320]);
  assert.deepEqual(media.widthsFor(200), [200]);
});

test("P2.1g: a picture becomes WebP copies under a new name in the Sydney month, stored, recorded and logged", async () => {
  const original = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: "#3a7" } })
    .jpeg()
    .withExif({ IFD0: { Make: "PhoneCam" }, IFD3: { GPSLatitudeRef: "S", GPSLatitude: "33/1 52/1 0/1" } })
    .toBuffer();
  assert.ok((await sharp(original).metadata()).exif, "the upload carries camera and location data");
  const answer = await media.upload(file(original), { alt_text: "A dog running on grass", title: "Running dog" }, ADMIN, at);
  assert.deepEqual(brief(answer), { code: 200, type: "builder_media", message: "Picture uploaded." });
  const widths = [320, 640, 960, 1280, 1920];
  assert.deepEqual(puts().map((c) => c.input.Key), COPY_KEYS);
  for (const call of puts()) {
    assert.equal(call.input.Bucket, "bucket");
    assert.equal(call.input.ContentType, "image/webp");
    assert.equal(call.input.CacheControl, "public, max-age=31536000, immutable", "a name is never reused, so a copy never changes");
    const meta = await sharp(call.input.Body).metadata();
    assert.equal(meta.format, "webp");
    assert.equal(meta.exif, undefined, "camera and location data are gone (PI4)");
  }
  assert.deepEqual(await Promise.all(puts().map(async (c) => (await sharp(c.input.Body).metadata()).width)), widths);
  const [insert] = writes;
  const largest = puts()[4].input.Body;
  assert.deepEqual(
    { ...insert.r, sizes: JSON.parse(insert.r.sizes) },
    {
      key: COPY_KEYS[4],
      url: `${CDN}/${COPY_KEYS[4]}`,
      mime: "image/webp",
      bytes: largest.length,
      width: 1920,
      height: 960,
      hash: sha(original),
      sizes: widths.map((w, i) => ({ width: w, height: w / 2, key: COPY_KEYS[i], url: `${CDN}/${COPY_KEYS[i]}`, bytes: puts()[i].input.Body.length })),
      alt: "A dog running on grass",
      title: "Running dog",
      by: 1,
      now: SYDNEY_NOW,
    },
  );
  assert.deepEqual(
    { id: answer.data.id, type: answer.data.type, url: answer.data.url, width: answer.data.width, sizes: answer.data.sizes.length, alt_text: answer.data.alt_text, hidden: answer.data.hidden, duplicate: answer.data.duplicate, uploaded_date: answer.data.uploaded_date },
    { id: 1, type: "picture", url: `${CDN}/${COPY_KEYS[4]}`, width: 1920, sizes: 5, alt_text: "A dog running on grass", hidden: false, duplicate: false, uploaded_date: SYDNEY_NOW },
  );
  assert.deepEqual({ type: logged[0].logType, data: logged[0].newData }, { type: "Builder media uploaded", data: { media: 1, key: COPY_KEYS[4], mime_type: "image/webp", bytes: largest.length, title: "Running dog" } });
});

test("P2.1g: the folder is the month on the Sydney calendar, not the server's", async () => {
  await media.upload(file(await picture(10, 10)), {}, ADMIN, { ...at, now: new Date("2026-11-30T14:00:00Z") }); // 1 am, 1 December in Sydney
  assert.equal(puts()[0].input.Key, `page-builder/2026/12/${ID}-10.webp`);
});

test("P2.1g: a picture the camera marked as turned is stored upright (PI4)", async () => {
  const turned = await sharp({ create: { width: 40, height: 20, channels: 3, background: "#3a7" } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const answer = await media.upload(file(turned), {}, ADMIN, at);
  assert.deepEqual({ width: answer.data.width, height: answer.data.height }, { width: 20, height: 40 });
  const meta = await sharp(puts()[0].input.Body).metadata();
  assert.deepEqual({ width: meta.width, height: meta.height, orientation: meta.orientation }, { width: 20, height: 40, orientation: undefined });
  s3Calls = [];
  const tall = await sharp({ create: { width: 1000, height: 700, channels: 3, background: "#7a3" } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const copies = (await media.upload(file(tall), {}, ADMIN, at)).data.sizes.map((s) => [s.width, s.height]);
  assert.deepEqual(copies, [[320, 457], [640, 914], [700, 1000]], "the copy widths come from the upright width");
});

test("P2.1g: PNG, WebP and GIF are taken by their content, whatever the name says, and stored as WebP", async () => {
  for (const [format, name, width] of [["png", "a.png", 30], ["webp", "b.webp", 30], ["gif", "c.gif", 30], ["png", "named-wrongly.jpg", 31], ["jpeg", "C:\\site.php.old\\photo.jpg", 32]]) {
    s3Calls = [];
    const answer = await media.upload(file(await picture(width, 30, format), name), {}, ADMIN, at);
    assert.equal(answer.code, 200, `${format} as ${name}`);
    assert.equal(puts()[0].input.ContentType, "image/webp");
  }
});

test("P2.1g: an animated GIF stays animated: every copy keeps every frame", async () => {
  const frame = (colour) => sharp({ create: { width: 600, height: 400, channels: 4, background: colour } }).png().toBuffer();
  const gif = await sharp([await frame("#f00"), await frame("#0f0"), await frame("#00f")], { join: { animated: true } }).gif().toBuffer();
  const answer = await media.upload(file(gif, "wave.gif"), {}, ADMIN, at);
  assert.deepEqual({ code: answer.code, width: answer.data.width, height: answer.data.height }, { code: 200, width: 600, height: 400 });
  assert.deepEqual(answer.data.sizes.map((s) => [s.width, s.height]), [[320, 213], [600, 400]]);
  for (const call of puts()) assert.equal((await sharp(call.input.Body).metadata()).pages, 3);
});

test("P2.1g: a PDF is stored as it is, once, as application/pdf, up to 25 MB", async () => {
  const pdf = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(200, 32), Buffer.from("\n%%EOF\n")]);
  const answer = await media.upload(file(pdf, "Guide.pdf"), { title: "Host guide" }, ADMIN, at);
  assert.deepEqual(brief(answer), { code: 200, type: "builder_media", message: "PDF uploaded." });
  assert.deepEqual(puts().map((c) => ({ key: c.input.Key, type: c.input.ContentType, same: c.input.Body.equals(pdf) })), [{ key: `page-builder/2026/12/${ID}.pdf`, type: "application/pdf", same: true }]);
  assert.deepEqual({ mime: writes[0].r.mime, width: writes[0].r.width, height: writes[0].r.height, sizes: writes[0].r.sizes }, { mime: "application/pdf", width: null, height: null, sizes: null });
  assert.deepEqual({ type: answer.data.type, sizes: answer.data.sizes }, { type: "pdf", sizes: [] });
  const atLimit = Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(media.LIMITS.PDF_BYTES - 5)]);
  assert.equal((await media.upload(file(atLimit, "big.pdf"), {}, ADMIN, at)).code, 200, "exactly 25 MB is allowed");
  const over = Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(media.LIMITS.PDF_BYTES - 4)]);
  assert.deepEqual(brief(await media.upload(file(over, "big.pdf"), {}, ADMIN, at)), { code: 400, type: "file", message: "The PDF is too large. The limit is 25 MB." });
});

test("P2.1g: a picture over 15 MB is refused, naming the limit, before it is opened (PI1)", async () => {
  const jpegStart = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  const over = Buffer.concat([jpegStart, Buffer.alloc(media.LIMITS.IMAGE_BYTES - 3)]);
  assert.deepEqual(brief(await media.upload(file(over), {}, ADMIN, at)), { code: 400, type: "file", message: "The picture is too large. The limit is 15 MB." });
  const atLimit = Buffer.concat([jpegStart, Buffer.alloc(media.LIMITS.IMAGE_BYTES - 4)]);
  assert.deepEqual(brief(await media.upload(file(atLimit), {}, ADMIN, at)), { code: 400, type: "file", message: "That picture could not be read. It may be damaged: choose another file." }, "15 MB passes the size check and is then opened");
  assert.equal(hashReads, 0, "a file that can't be opened never reaches the table");
  nothingStored();
});

test("P2.1g: SVG, files that are not pictures, damaged pictures, dangerous names and empty uploads are refused (PI2, PI3)", async () => {
  const cases = [
    [file(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'), "logo.svg"), "SVG pictures can't be uploaded, because they can carry scripts. Choose a JPG, PNG, WebP or GIF picture."],
    [file(Buffer.from('\ufeff  <?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>'), "logo.png"), "SVG pictures can't be uploaded, because they can carry scripts. Choose a JPG, PNG, WebP or GIF picture."],
    [file(Buffer.from("just some words, not a picture"), "photo.jpg"), "That file is not a JPG, PNG, WebP or GIF picture or a PDF. Choose another file."],
    [file(Buffer.from("MZ\x90\x00 an executable"), "photo.jpg"), "That file is not a JPG, PNG, WebP or GIF picture or a PDF. Choose another file."],
    [file(Buffer.from("RIFF\x00\x00\x00\x00WAVEfmt "), "photo.webp"), "That file is not a JPG, PNG, WebP or GIF picture or a PDF. Choose another file."],
    [file(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("broken")])), "That picture could not be read. It may be damaged: choose another file."],
    [file(await picture(10, 10), "shell.php.jpg"), "That file name is not allowed."],
    [file(await picture(10, 10), "C:\\uploads\\run.exe.png"), "That file name is not allowed."],
    [file(Buffer.alloc(0)), "Choose a picture or a PDF to upload."],
    [null, "Choose a picture or a PDF to upload."],
  ];
  for (const [upload, message] of cases) {
    const answer = await media.upload(upload, {}, ADMIN, at);
    assert.deepEqual(brief(answer), { code: 400, type: "file", message }, upload ? upload.originalname : "no file");
  }
  nothingStored();
});

test("P2.1g: a picture with too many pixels is refused before it is decoded whole", async () => {
  const answer = await media.upload(file(await picture(30, 30)), {}, ADMIN, { ...at, pixelLimit: 899 });
  assert.deepEqual(brief(answer), { code: 400, type: "file", message: "That picture has too many pixels to use on a page. Choose one under 100 megapixels." });
  assert.equal((await media.upload(file(await picture(30, 30)), {}, ADMIN, { ...at, pixelLimit: 900 })).code, 200, "exactly at the limit is allowed");
  assert.equal(media.LIMITS.PIXELS, 100000000);
  const frame = (colour) => sharp({ create: { width: 60, height: 40, channels: 4, background: colour } }).png().toBuffer();
  const gif = await sharp([await frame("#f00"), await frame("#0f0"), await frame("#00f")], { join: { animated: true } }).gif().toBuffer();
  const animated = await media.upload(file(gif, "wave.gif"), {}, ADMIN, { ...at, pixelLimit: 60 * 40 * 3 - 1 });
  assert.equal(animated.message, "That picture has too many pixels to use on a page. Choose one under 100 megapixels.", "every frame counts");
});

test("P2.1g: S3 failing part-way gives a clear message, saves nothing and takes away the copies already stored (PI5)", async () => {
  failPutAt = 3;
  const answer = await media.upload(file(await picture(2000, 1000)), {}, ADMIN, at);
  assert.deepEqual(brief(answer), { code: 503, type: "storage", message: "The file could not be stored right now, so nothing was saved. Please try again in a moment." });
  assert.deepEqual(removed(), COPY_KEYS.slice(0, 2));
  assert.equal(writes.length, 0);
  assert.equal(logged.length, 0);
});

test("P2.1g: the table busy or failing after S3 took the copies: they are taken away again and nothing is half saved", async () => {
  lockFree = false;
  const busy = await media.upload(file(await picture(2000, 1000)), {}, ADMIN, at);
  assert.deepEqual(brief(busy), { code: 409, type: "busy", message: "Someone else is changing the media library right now. Please try again in a moment." });
  assert.deepEqual(removed(), [...COPY_KEYS].sort());
  lockFree = true;
  failInsert = true;
  s3Calls = [];
  await assert.rejects(media.upload(file(await picture(2000, 1000)), {}, ADMIN, at), /connection lost/);
  assert.deepEqual(removed(), [...COPY_KEYS].sort());
  assert.equal(writes.length, 0);
  assert.equal(logged.length, 0);
});

test("P2.1g: S3 not set up, or a storage address the page builder would refuse: nothing is uploaded", async () => {
  delete process.env.AWS_S3_BUCKET;
  assert.deepEqual(brief(await media.upload(file(await picture(10, 10)), {}, ADMIN, at)), { code: 503, type: "not_set_up", message: "Uploads are not set up on this server yet." });
  process.env.AWS_S3_BUCKET = "bucket";
  process.env.BUILDER_MEDIA_ORIGINS = "https://other.example.test";
  const refused = await media.upload(file(await picture(10, 10)), {}, ADMIN, at);
  assert.deepEqual(brief(refused), { code: 503, type: "not_set_up", message: "Uploads can't be used yet: the page builder is not set up to show files from the storage. Nothing was uploaded." });
  nothingStored();
});

test("P2.1g: the same file twice offers the library's copy and uploads nothing (PI6); a hidden copy says how to use it", async () => {
  const original = await picture(50, 40);
  const first = await media.upload(file(original), { title: "First" }, ADMIN, at);
  s3Calls = [];
  writes = [];
  logged = [];
  const again = await media.upload(file(original, "copy-of-photo.jpg"), { title: "Second" }, ADMIN, at);
  assert.deepEqual(brief(again), { code: 200, type: "builder_media", message: "This picture is already in the media library, so that one is used." });
  assert.deepEqual({ id: again.data.id, duplicate: again.data.duplicate, title: again.data.title }, { id: first.data.id, duplicate: true, title: "First" });
  nothingStored();
  rows[0].deleted_date = "2026-12-09 10:00:00";
  const hidden = await media.upload(file(original), {}, ADMIN, at);
  assert.deepEqual({ ...brief(hidden), hidden: hidden.data.hidden }, { code: 200, type: "builder_media", message: "This picture is already in the media library but hidden. Show it again to use it.", hidden: true });
  rows.push({ ...rows[0], id: 2, storage_key: "page-builder/2026/12/second-50.webp", deleted_date: null });
  assert.deepEqual({ id: (await media.upload(file(original), {}, ADMIN, at)).data.id }, { id: 2 }, "a copy still in the library is offered before a hidden one");
  const pdf = Buffer.from("%PDF-1.4 the same guide");
  await media.upload(file(pdf, "a.pdf"), {}, ADMIN, at);
  assert.equal((await media.upload(file(pdf, "b.pdf"), {}, ADMIN, at)).message, "This PDF is already in the media library, so that one is used.");
});

test("P2.1g: the same file uploaded twice at the same moment keeps one row: the second upload's copies are taken away", async () => {
  const original = await picture(2000, 1000);
  raceRow = { id: 7, storage_key: "page-builder/2026/12/first-1920.webp", public_url: `${CDN}/page-builder/2026/12/first-1920.webp`, mime_type: "image/webp", file_bytes: 10, width: 1920, height: 960, content_hash: sha(original), sizes: "[]", alt_text: "", title: "Theirs", uploaded_by: 2, uploaded_date: "2026-12-10 10:59:59", deleted_date: null };
  const answer = await media.upload(file(original), {}, ADMIN, at);
  assert.deepEqual({ ...brief(answer), id: answer.data.id, duplicate: answer.data.duplicate }, { code: 200, type: "builder_media", message: "This picture is already in the media library, so that one is used.", id: 7, duplicate: true });
  assert.equal(hashReads, 2, "read again inside the lock");
  assert.deepEqual(removed(), [...COPY_KEYS].sort());
  assert.equal(writes.length, 0);
  assert.equal(logged.length, 0);
});

test("P2.1g: alt text and a title are plain text: up to 255 and 150, no < or >, trimmed, empty allowed", () => {
  const problem = (body) => (v.mediaDetails.validate(body).error || {}).message || null;
  assert.equal(problem({ alt_text: "a".repeat(255), title: "t".repeat(150) }), null);
  assert.equal(problem({ alt_text: "a".repeat(256) }), "The description can be up to 255 characters.");
  assert.equal(problem({ title: "t".repeat(151) }), "The title can be up to 150 characters.");
  assert.equal(problem({ alt_text: "<img onerror>" }), "The description can't contain < or >.");
  assert.equal(problem({ title: "a > b" }), "The title can't contain < or >.");
  assert.deepEqual(v.mediaDetails.validate({ alt_text: "  Dog  " }).value, { alt_text: "Dog", title: "" });
  assert.deepEqual(v.mediaDetails.validate({}).value, { alt_text: "", title: "" });
  assert.equal(problem({ key: "x" }), '"key" is not allowed');
  const change = (body) => (v.mediaChange.validate(body).error || {}).message || null;
  assert.equal(change({}), "Send a description, a title or both.");
  assert.deepEqual(v.mediaChange.validate({ title: " T " }).value, { title: "T" }, "a change fills in nothing it was not sent");
  assert.equal(change({ alt_text: "a".repeat(256) }), "The description can be up to 255 characters.");
});

test("P2.1g: the description and the title change; a missing item is 404; each change is logged with what it was", async () => {
  await media.upload(file(await picture(10, 10)), { alt_text: "Old", title: "T" }, ADMIN, at);
  logged = [];
  const changed = await media.change(1, { alt_text: "A brown dog", title: "Dog" }, ADMIN);
  assert.deepEqual({ ...brief(changed), alt: changed.data.alt_text, title: changed.data.title }, { code: 200, type: "builder_media", message: "Details saved.", alt: "A brown dog", title: "Dog" });
  assert.deepEqual({ type: logged[0].logType, old: logged[0].oldData, now: logged[0].newData }, { type: "Builder media details changed", old: { alt_text: "Old", title: "T" }, now: { alt_text: "A brown dog", title: "Dog" } });
  const titleOnly = await media.change(1, { title: "Only the title" }, ADMIN);
  assert.deepEqual({ alt: titleOnly.data.alt_text, title: titleOnly.data.title }, { alt: "A brown dog", title: "Only the title" }, "a field left out keeps its value");
  assert.deepEqual(brief(await media.change(99, { alt_text: "", title: "" }, ADMIN)), { code: 404, type: "not_found", message: "That file can't be found in the media library." });
  lockFree = false;
  assert.equal((await media.change(1, { alt_text: "x", title: "" }, ADMIN)).code, 409);
});

test("P2.1g: hiding keeps the files, so pages and old versions keep their pictures; twice changes nothing; each is logged once", async () => {
  await media.upload(file(await picture(10, 10)), {}, ADMIN, at);
  logged = [];
  s3Calls = [];
  const hidden = await media.hide(1, ADMIN, at);
  assert.deepEqual({ ...brief(hidden), hidden: hidden.data.hidden, date: hidden.data.hidden_date }, { code: 200, type: "builder_media", message: "Hidden from the media library. Pages that use it keep showing it.", hidden: true, date: SYDNEY_NOW });
  assert.deepEqual(brief(await media.hide(1, ADMIN, at)), { code: 200, type: "builder_media", message: "This is already hidden." });
  const shown = await media.show(1, ADMIN);
  assert.deepEqual({ ...brief(shown), hidden: shown.data.hidden, date: shown.data.hidden_date }, { code: 200, type: "builder_media", message: "Shown in the media library again.", hidden: false, date: null });
  assert.deepEqual(brief(await media.show(1, ADMIN)), { code: 200, type: "builder_media", message: "This is already in the media library." });
  assert.deepEqual(logged.map((e) => e.logType), ["Builder media hidden", "Builder media shown"]);
  assert.equal(s3Calls.length, 0, "nothing is ever removed from S3 here");
  assert.deepEqual(brief(await media.hide(99, ADMIN, at)), { code: 404, type: "not_found", message: "That file can't be found in the media library." });
  assert.deepEqual(brief(await media.show(99, ADMIN)), { code: 404, type: "not_found", message: "That file can't be found in the media library." });
});

test("P2.1g: where used: live content, open drafts and scheduled versions of every builder entry, found by the file's own id", async () => {
  await media.upload(file(await picture(700, 350)), {}, ADMIN, at);
  const url = `${CDN}/page-builder/2026/12/${ID}-640.webp`;
  pages = [
    { id: 10, kind: "page", entry_key: "about", name: "About Us", deleted_date: null, content: JSON.stringify({ sections: [{ type: "picture", props: { src: url } }] }) },
    { id: 11, kind: "saved_section", entry_key: "price_notes", name: "Price notes", deleted_date: null, content: "{}" },
    { id: 12, kind: "revision", parent_id: 11, state: "draft", version_no: 4, entry_key: null, name: "", deleted_date: null, content: JSON.stringify({ sections: [{ type: "gallery", props: { items: [{ src: url }] } }] }) },
    { id: 14, kind: "revision", parent_id: 10, state: "scheduled", version_no: 7, entry_key: null, name: "", deleted_date: null, content: JSON.stringify({ src: url }) },
    { id: 15, kind: "revision", parent_id: 10, state: "scheduled", version_no: 6, entry_key: null, name: "", deleted_date: null, content: JSON.stringify({ src: url }) },
    { id: 16, kind: "page", entry_key: "old", name: "Old page", deleted_date: "2026-12-01 09:00:00", content: JSON.stringify({ src: url }) },
    { id: 13, kind: "page", entry_key: "other", name: "Other", deleted_date: null, content: JSON.stringify({ src: `${CDN}/page-builder/2026/12/another-640.webp` }) },
  ];
  const answer = await media.whereUsed(1);
  assert.deepEqual(brief(answer), { code: 200, type: "builder_media_used", message: "Used on 3 pages, templates or parts." });
  assert.deepEqual(answer.data.used, [
    { kind: "page", key: "about", name: "About Us", in_bin: false, live: true, draft: null, scheduled: [6, 7] },
    { kind: "saved_section", key: "price_notes", name: "Price notes", in_bin: false, live: false, draft: 4, scheduled: [] },
    { kind: "page", key: "old", name: "Old page", in_bin: true, live: true, draft: null, scheduled: [] },
  ]);
  assert.equal(answer.data.note, "Older published versions are not searched. Files are never removed from storage, so older versions keep their pictures.");
  pages = pages.slice(0, 1);
  assert.equal((await media.whereUsed(1)).message, "Used on 1 page, template or part.");
  pages = [];
  assert.deepEqual({ message: (await media.whereUsed(1)).message, used: (await media.whereUsed(1)).data.used }, { message: "Not used on any page, template or part.", used: [] });
  assert.equal(media.usedPattern(`page-builder/2026/12/${ID}-1920.webp`), `%${ID}%`);
  assert.equal(media.usedPattern(`page-builder/2026/12/${ID}.pdf`), `%${ID}%`);
  assert.equal(media.usedPattern("page-builder/2026/12/odd_name%!.pdf"), "%page-builder/2026/12/odd!_name!%!!%");
  assert.deepEqual(brief(await media.whereUsed(99)), { code: 404, type: "not_found", message: "That file can't be found in the media library." });
});

test("P2.1g: the list is newest first through idx_page_media_library, sorts on the server ending on the id, filters and a literal search", () => {
  const paging = { sort: "uploaded_date", order: "desc", perPage: 25, offset: 0 };
  const built = media.listQuery({}, paging);
  assert.equal(built.sql, `${SQL.LIST_SELECT} WHERE deleted_date IS NULL ORDER BY uploaded_date DESC, id DESC LIMIT :limit OFFSET :offset`);
  assert.equal(built.countSql, `${SQL.LIST_COUNT} WHERE deleted_date IS NULL`);
  assert.deepEqual(built.replacements, { limit: 25, offset: 0 });
  assert.match(media.listQuery({ state: "hidden" }, paging).sql, /WHERE deleted_date IS NOT NULL ORDER/);
  assert.match(media.listQuery({ state: "all" }, paging).sql, /FROM dtm_page_media ORDER BY/);
  assert.match(media.listQuery({ type: "pdf" }, paging).sql, /WHERE deleted_date IS NULL AND mime_type = 'application\/pdf' ORDER/);
  assert.match(media.listQuery({ type: "picture" }, paging).sql, /WHERE deleted_date IS NULL AND mime_type <> 'application\/pdf' ORDER/);
  const searched = media.listQuery({ search: "50%_off" }, paging);
  /* Owner, 18 Dec 2026: each word is its own group (here one word), every group required. */
  assert.match(searched.sql, /AND \(\(title LIKE :like0 OR alt_text LIKE :like0\)\) ORDER/);
  assert.match(searched.countSql, /AND \(\(title LIKE :like0 OR alt_text LIKE :like0\)\)$/);
  assert.equal(searched.replacements.like0, "%50\\%\\_off%");
  for (const [sort, column] of Object.entries(media.SORTS)) {
    for (const order of ["asc", "desc"]) {
      const way = order.toUpperCase();
      assert.ok(media.listQuery({}, { ...paging, sort, order }).sql.endsWith(` ORDER BY ${column} ${way}, id ${way} LIMIT :limit OFFSET :offset`), `${sort} ${order}`);
    }
  }
  assert.deepEqual(Object.keys(media.SORTS), ["uploaded_date", "title", "file_bytes", "width"]);
});

test("P2.1g: the fixed reads go through a key, and where-used never sends a page's content back", () => {
  assert.match(SQL.BY_ID, /FROM dtm_page_media WHERE id = :id$/);
  assert.match(SQL.BY_HASH, /FROM dtm_page_media WHERE content_hash = :hash ORDER BY id LIMIT 5$/);
  assert.match(SQL.HIDE, /WHERE id = :id AND deleted_date IS NULL$/);
  assert.match(SQL.SHOW, /WHERE id = :id AND deleted_date IS NOT NULL$/);
  for (const name of ["USED_MAIN", "USED_VERSIONS"]) {
    assert.doesNotMatch(SQL[name].split(" FROM ")[0], /content/, `${name} selects no content`);
    assert.ok(SQL[name].endsWith("LIKE :pattern ESCAPE '!'"), name);
  }
  assert.match(SQL.USED_MAIN, / FROM dtm_page FORCE INDEX \(idx_page_kind\) WHERE kind IN \('page', 'template', 'saved_section', 'shared_part', 'component'\) AND parent_id IS NULL AND /);
  assert.match(SQL.USED_VERSIONS, / FROM dtm_page v FORCE INDEX \(idx_page_schedule\) JOIN dtm_page m ON m\.id = v\.parent_id WHERE v\.kind = 'revision' AND v\.state IN \('draft', 'scheduled'\) AND /);
});

test("P2.1g: the list answers its rows and the whole count, each row as the library shows it", async () => {
  await media.upload(file(await picture(10, 10)), { title: "Small" }, ADMIN, at);
  const answer = await media.list({}, { page: 1, perPage: 25, offset: 0, sort: "uploaded_date", order: "desc" });
  assert.deepEqual({ total: answer.total, page: answer.page, perPage: answer.perPage, rows: answer.rows.length }, { total: 1, page: 1, perPage: 25, rows: 1 });
  assert.deepEqual(Object.keys(answer.rows[0]), ["id", "type", "url", "key", "mime_type", "file_bytes", "width", "height", "sizes", "alt_text", "title", "uploaded_by", "uploaded_date", "hidden", "hidden_date"]);
  assert.equal(answer.rows[0].sizes[0].url, `${CDN}/page-builder/2026/12/${ID}-10.webp`);
  rows[0].sizes = "not json";
  assert.deepEqual((await media.one(1)).data.sizes, [], "a damaged sizes column reads as no copies, never a crash");
  assert.deepEqual(brief(await media.one(99)), { code: 404, type: "not_found", message: "That file can't be found in the media library." });
});

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 9, name: "Bookings only", access_level: "admin", access_type: "selected" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "Admin", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const signedIn = async (id) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  const auth = (r) => r.set("Authorization", `Bearer ${token}`);
  return { get: (url) => auth(request(app).get(url)), post: (url) => auth(request(app).post(url)), put: (url) => auth(request(app).put(url)) };
};
const withAdmins = async (work) => {
  const db = fakeDb.install({ Roll: ROLES, ModuleAction: [], RollAction: [], User: [person(1, 1), person(5, 9)] });
  const checkPassword = laravel.checkEmailPassword;
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
  try {
    await work();
  } finally {
    db.restore();
    laravel.checkEmailPassword = checkPassword;
  }
};
const ROUTES = [
  ["get", "/media", "builder.view"],
  ["post", "/media", "builder.edit"],
  ["get", "/media/:id", "builder.view"],
  ["put", "/media/:id", "builder.edit"],
  ["get", "/media/:id/used", "builder.view"],
  ["post", "/media/:id/hide", "builder.publish"],
  ["post", "/media/:id/show", "builder.publish"],
];

test("P2.1g: reading needs builder.view, uploading and describing builder.edit, hiding and showing builder.publish, checked before the file is read", () => {
  for (const [method, path, needed] of ROUTES) {
    const layer = builderRoutes.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
    assert.ok(layer, `${method} ${path}`);
    for (const held of ["builder.view", "builder.edit", "builder.publish"]) {
      let passed = false;
      const res = { status: () => res, json: () => res };
      layer.route.stack[0].handle({ admin: { permissions: [held] } }, res, () => {
        passed = true;
      });
      assert.equal(passed, held === needed, `${method} ${path} with only ${held}`);
    }
  }
  const index = (path) => builderRoutes.stack.findIndex((l) => l.route && l.route.path === path);
  for (const [, path] of ROUTES) assert.ok(index(path) < index("/:kind/:key"), `${path} comes before the page builder's /:kind/:key routes`);
});

test("P2.1g: signed out is 401 and a role without the page builder 403, on every media route", async () => {
  await withAdmins(async () => {
    const other = await signedIn(5);
    for (const [method, path] of ROUTES) {
      const url = `/api/builder${path.replace(":id", "1")}`;
      assert.equal((await request(app)[method](url)).status, 401, `${method} ${url}`);
      const refused = await other[method](url);
      assert.deepEqual({ status: refused.status, type: refused.body.type }, { status: 403, type: "permission" }, `${method} ${url}`);
    }
  });
  assert.deepEqual({ puts: puts().length, writes: writes.length }, { puts: 0, writes: 0 });
  assert.deepEqual(logged.filter((e) => e.logType.startsWith("Builder media")), [], "only the sign-ins were logged");
});

test("P2.1g: an administrator uploads, lists, reads, describes, checks, hides and shows through the routes", async () => {
  await withAdmins(async () => {
    const admin = await signedIn(1);
    const made = await admin.post("/api/builder/media").attach("file", await picture(800, 400), "photo.jpg").field("alt_text", "A dog").field("title", "Dog");
    assert.deepEqual({ status: made.status, success: made.body.success, type: made.body.type, width: made.body.data.width }, { status: 200, success: "1", type: "builder_media", width: 800 });
    const extra = await admin.post("/api/builder/media").attach("file", await picture(10, 10), "photo.jpg").field("owner", "1");
    assert.deepEqual({ status: extra.status, type: extra.body.type }, { status: 400, type: "validation" });
    const two = await admin.post("/api/builder/media").attach("file", await picture(10, 10), "a.jpg").attach("file", await picture(11, 10), "b.jpg");
    assert.deepEqual({ status: two.status, message: two.body.message }, { status: 400, message: "Choose one file at a time." });
    const tooBig = await admin.post("/api/builder/media").attach("file", Buffer.alloc(media.LIMITS.UPLOAD_BYTES + 1), "huge.pdf");
    assert.deepEqual({ status: tooBig.status, message: tooBig.body.message }, { status: 400, message: "The file is too large. Pictures can be up to 15 MB and PDFs up to 25 MB." });
    const listed = await admin.get("/api/builder/media?sort=title&order=asc&per_page=10&type=picture&state=active&search=dog");
    assert.deepEqual({ status: listed.status, type: listed.body.type, rows: listed.body.data.rows.length }, { status: 200, type: "builder_media_library", rows: 1 });
    assert.ok(listed.body.data.pagination);
    assert.match(listCalls[0].sql, / ORDER BY title ASC, id ASC LIMIT :limit OFFSET :offset$/);
    assert.equal((await admin.get("/api/builder/media?type=video")).status, 400);
    assert.equal((await admin.get("/api/builder/media?sort=storage_key")).status, 400);
    assert.equal((await admin.get("/api/builder/media/1")).body.data.title, "Dog");
    assert.equal((await admin.get("/api/builder/media/abc")).status, 400);
    assert.equal((await admin.get("/api/builder/media/0")).status, 400);
    assert.equal((await admin.put("/api/builder/media/1").send({ alt_text: "A brown dog", title: "Dog" })).body.data.alt_text, "A brown dog");
    assert.equal((await admin.put("/api/builder/media/1").send({ alt_text: "<b>" })).status, 400);
    assert.equal((await admin.get("/api/builder/media/1/used")).body.type, "builder_media_used");
    assert.equal((await admin.post("/api/builder/media/1/hide")).body.data.hidden, true);
    assert.equal((await admin.post("/api/builder/media/1/show")).body.data.hidden, false);
    assert.equal((await admin.post("/api/builder/media/1/show").send({ extra: 1 })).status, 400);
    assert.deepEqual(logged.map((e) => e.logType).filter((t) => t.startsWith("Builder media")), ["Builder media uploaded", "Builder media details changed", "Builder media hidden", "Builder media shown"]);
  });
});
