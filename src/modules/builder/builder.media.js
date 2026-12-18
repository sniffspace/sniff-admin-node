// Page builder media library (P2.1g, 10 December 2026; design section 11, scenarios PI1 to PI6): the pictures
// and PDFs pages show, recorded in dtm_page_media with the files in the S3 bucket.
//
// An upload is judged by its content, never by its name or the type the browser claims. A picture is turned
// upright, saved as WebP copies 320 to 1920 wide (never wider than it is) and keeps none of the original's
// metadata, so camera and location data are gone; an animated GIF stays animated. A PDF is stored as it was
// sent. Every file gets a new name under page-builder/<Sydney year>/<month>/, so a stored file never changes
// and browsers may keep it for good.
//
// The same file uploaded again is found by the SHA-256 of what was sent, and the library's copy is offered
// instead; the check is made again under the lock just before the row is written, so two uploads of one file
// at the same moment still keep one row.
//
// Nothing is removed from S3 except the copies of an upload that did not finish. Hiding keeps the files, so
// pages and older versions that show them keep working.
const crypto = require("node:crypto");
const sharp = require("sharp");
const { sequelize } = require("../../bootstrap/database");
const { searchWords, wordGroups } = require("../../helpers/search.helper");
const { siteNow } = require("../../helpers/clock.helper");
const { withNamedLock } = require("../../helpers/lock.helper");
const { wallText } = require("../../helpers/db-date.helper");
const log = require("../../helpers/log.helper");
const s3 = require("../../services/s3.service");
const { checkOptions } = require("./builder.config");
const { insertIdOf } = require("./builder.versions");

const MB = 1024 * 1024;
const LIMITS = Object.freeze({ IMAGE_BYTES: 15 * MB, PDF_BYTES: 25 * MB, UPLOAD_BYTES: 25 * MB, PIXELS: 100000000 });
const WIDTHS = Object.freeze([320, 640, 960, 1280, 1920]);
const FOLDER = "page-builder";
const PDF = "application/pdf";
const WEBP = "image/webp";
const WEBP_QUALITY = 82;
/* A name is never used twice, so what is stored under it never changes. */
const CACHE = "public, max-age=31536000, immutable";
const LOCK = "builder_media";
const BUSY = "Someone else is changing the media library right now. Please try again in a moment.";
const NOTE = "Older published versions are not searched. Files are never removed from storage, so older versions keep their pictures.";
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/* A second extension that a server could run or a browser could open as a page (QC section 10). */
const DANGEROUS_NAME = /\.(?:php\d?|phtml|phar|cgi|pl|py|rb|asp|aspx|jsp|js|mjs|html?|xhtml|svg|exe|com|scr|msi|bat|cmd|sh|ps1|jar|vbs)\./i;
/* The unique id every stored name carries, whatever copy of the file a page points at. */
const UNIQUE_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-\d+)?\.(?:webp|pdf)$/i;

const SAY = Object.freeze({
  choose: "Choose a picture or a PDF to upload.",
  badName: "That file name is not allowed.",
  svg: "SVG pictures can't be uploaded, because they can carry scripts. Choose a JPG, PNG, WebP or GIF picture.",
  notAllowed: "That file is not a JPG, PNG, WebP or GIF picture or a PDF. Choose another file.",
  pictureTooLarge: "The picture is too large. The limit is 15 MB.",
  pdfTooLarge: "The PDF is too large. The limit is 25 MB.",
  unreadable: "That picture could not be read. It may be damaged: choose another file.",
  tooManyPixels: "That picture has too many pixels to use on a page. Choose one under 100 megapixels.",
  notSetUp: "Uploads are not set up on this server yet.",
  notShown: "Uploads can't be used yet: the page builder is not set up to show files from the storage. Nothing was uploaded.",
  storage: "The file could not be stored right now, so nothing was saved. Please try again in a moment.",
  notFound: "That file can't be found in the media library.",
});

const COLUMNS = "id, storage_key, public_url, mime_type, file_bytes, width, height, sizes, alt_text, title, uploaded_by, uploaded_date, deleted_date";
const LIST_SELECT = `SELECT ${COLUMNS} FROM dtm_page_media`;
/* Builder entries that can hold a picture; screen words hold words only. */
const HOLDERS = "'page', 'template', 'saved_section', 'shared_part', 'component'";
const SQL = Object.freeze({
  LIST_SELECT,
  LIST_COUNT: "SELECT COUNT(*) AS total FROM dtm_page_media",
  BY_ID: `${LIST_SELECT} WHERE id = :id`,
  BY_HASH: `${LIST_SELECT} WHERE content_hash = :hash ORDER BY id LIMIT 5`,
  INSERT: "INSERT INTO dtm_page_media (storage_key, public_url, mime_type, file_bytes, width, height, content_hash, sizes, alt_text, title, uploaded_by, uploaded_date) VALUES (:key, :url, :mime, :bytes, :width, :height, :hash, :sizes, :alt, :title, :by, :now)",
  CHANGE: "UPDATE dtm_page_media SET alt_text = :alt, title = :title WHERE id = :id",
  HIDE: "UPDATE dtm_page_media SET deleted_date = :now WHERE id = :id AND deleted_date IS NULL",
  SHOW: "UPDATE dtm_page_media SET deleted_date = NULL WHERE id = :id AND deleted_date IS NOT NULL",
  USED_MAIN: `SELECT id, kind, entry_key, name, deleted_date FROM dtm_page FORCE INDEX (idx_page_kind) WHERE kind IN (${HOLDERS}) AND parent_id IS NULL AND content LIKE :pattern ESCAPE '!'`,
  USED_VERSIONS: "SELECT m.id, m.kind, m.entry_key, m.name, m.deleted_date, v.state, v.version_no FROM dtm_page v FORCE INDEX (idx_page_schedule) JOIN dtm_page m ON m.id = v.parent_id WHERE v.kind = 'revision' AND v.state IN ('draft', 'scheduled') AND v.content LIKE :pattern ESCAPE '!'",
});
const SORTS = Object.freeze({ uploaded_date: "uploaded_date", title: "title", file_bytes: "file_bytes", width: "width" });

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });
const refuse = (message) => fail(400, "file", message);
const notFound = () => fail(404, "not_found", SAY.notFound);
const run = (sql, replacements) => sequelize.query(sql, { replacements });
const rowsOf = async (sql, replacements) => (await run(sql, replacements))[0];
const wallOrNull = (value) => wallText(value) || null;
const numberOrNull = (value) => (value === null || value === undefined ? null : Number(value));

/**
 * The widths of the copies made of a picture: the standard ones below its own width, then its width up to 1920.
 *
 * @param {number} width - The picture's upright width in pixels.
 * @returns {number[]} The copy widths, narrowest first.
 */
function widthsFor(width) {
  const widest = Math.min(width, WIDTHS[WIDTHS.length - 1]);
  return [...WIDTHS.filter((w) => w < widest), widest];
}

/**
 * What a file is, read from its first bytes; the name and the type the browser sent are never trusted.
 *
 * @param {Buffer} buffer - The upload.
 * @returns {("jpeg"|"png"|"gif"|"webp"|"pdf"|"svg"|null)} The kind of file, or null when it is none of these.
 */
function kindOf(buffer) {
  const head = buffer.subarray(0, 12).toString("latin1");
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "jpeg";
  if (buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return "png";
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return "gif";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "webp";
  if (head.startsWith("%PDF-")) return "pdf";
  if (buffer.subarray(0, 1024).toString("utf8").toLowerCase().includes("<svg")) return "svg";
  return null;
}

/**
 * Why uploads can't be used on this server, or null when they can: S3 must be set up, and the address the files
 * are served from must be one the block checker accepts, or a page could never show what was uploaded.
 *
 * @returns {object|null} The 503 answer, or null.
 */
function storageProblem() {
  if (!process.env.AWS_S3_BUCKET || !process.env.AWS_REGION) return fail(503, "not_set_up", SAY.notSetUp);
  let origin = "";
  try {
    origin = new URL(s3.publicUrl(`${FOLDER}/check`)).origin;
  } catch {
    /* a broken public address is the same as one the builder does not accept */
  }
  return checkOptions().mediaOrigins.includes(origin) ? null : fail(503, "not_set_up", SAY.notShown);
}

/**
 * Reads a picture's size from its header, without decoding it, and refuses one that is damaged or too big.
 *
 * @param {Buffer} buffer - The upload.
 * @param {number} pixelLimit - The most pixels allowed, every frame counted.
 * @returns {Promise<{problem: object}|{width: number, height: number, frames: number, turned: boolean}>} The upright size.
 */
async function openPicture(buffer, pixelLimit) {
  let meta;
  try {
    meta = await sharp(buffer).metadata();
  } catch {
    return { problem: refuse(SAY.unreadable) };
  }
  const width = Number(meta.width);
  const height = Number(meta.height);
  if (!(width > 0 && height > 0)) return { problem: refuse(SAY.unreadable) };
  const frames = Math.max(1, Number(meta.pages) || 1);
  if (width * height * frames > pixelLimit) return { problem: refuse(SAY.tooManyPixels) };
  /* EXIF orientations 5 to 8 turn the picture a quarter, so its upright width is its stored height. */
  const turned = frames === 1 && Number(meta.orientation) >= 5;
  return { width: turned ? height : width, height: turned ? width : height, frames, turned };
}

/**
 * Makes the WebP copies of a picture. Nothing of the original's metadata is copied, so camera and location data
 * are gone; a still picture is turned upright first.
 *
 * @param {Buffer} buffer - The upload.
 * @param {{width: number, frames: number}} picture - What openPicture found.
 * @param {number} pixelLimit - The most pixels allowed while decoding.
 * @returns {Promise<{problem: object}|{copies: {width: number, height: number, body: Buffer}[]}>} The copies, narrowest first.
 */
async function copiesOf(buffer, picture, pixelLimit) {
  const animated = picture.frames > 1;
  const copies = [];
  try {
    for (const width of widthsFor(picture.width)) {
      const image = sharp(buffer, { animated, limitInputPixels: pixelLimit });
      const { data, info } = await (animated ? image : image.rotate()).resize({ width, withoutEnlargement: true }).webp({ quality: WEBP_QUALITY }).toBuffer({ resolveWithObject: true });
      copies.push({ width: info.width, height: animated ? Number(info.pageHeight) || Math.round(info.height / picture.frames) : info.height, body: data });
    }
  } catch {
    return { problem: refuse(SAY.unreadable) };
  }
  return { copies };
}

/**
 * The copies recorded for a file, read safely: a damaged column reads as none rather than breaking the library.
 *
 * @param {string|null} text - The stored sizes JSON.
 * @returns {object[]} The copies.
 */
function sizesOf(text) {
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * A file as the library shows it.
 *
 * @param {object} row - A dtm_page_media row.
 * @returns {object} The file's details.
 */
function shape(row) {
  const mime = String(row.mime_type);
  const hiddenDate = wallOrNull(row.deleted_date);
  return {
    id: Number(row.id),
    type: mime === PDF ? "pdf" : "picture",
    url: row.public_url,
    key: row.storage_key,
    mime_type: mime,
    file_bytes: Number(row.file_bytes),
    width: numberOrNull(row.width),
    height: numberOrNull(row.height),
    sizes: sizesOf(row.sizes),
    alt_text: row.alt_text || "",
    title: row.title || "",
    uploaded_by: Number(row.uploaded_by),
    uploaded_date: wallOrNull(row.uploaded_date),
    hidden: Boolean(hiddenDate),
    hidden_date: hiddenDate,
  };
}

const readRow = async (id) => (await rowsOf(SQL.BY_ID, { id }))[0] || null;

/** The library's copy of a file with this checksum, one still shown before a hidden one, or null. */
async function sameFileOf(hash) {
  const found = await rowsOf(SQL.BY_HASH, { hash });
  return found.find((row) => !wallOrNull(row.deleted_date)) || found[0] || null;
}

/**
 * The answer for a file that is already in the library.
 *
 * @param {object} row - The library's copy.
 * @returns {object} The 200 answer, marked as a duplicate.
 */
function offered(row) {
  const file = shape(row);
  const what = file.type === "pdf" ? "PDF" : "picture";
  const message = file.hidden ? `This ${what} is already in the media library but hidden. Show it again to use it.` : `This ${what} is already in the media library, so that one is used.`;
  return ok(message, "builder_media", { ...file, duplicate: true });
}

/** Takes away the copies of an upload that did not finish; a failure here only leaves files no page knows of. */
async function takeBack(keys) {
  const result = await s3.deletePhotos(keys, FOLDER);
  if (result.error) console.error(`[builder media] ${keys.length} stored file(s) of an unfinished upload could not be removed: ${result.error}`);
}

/**
 * Adds a picture or a PDF to the media library.
 *
 * @param {{buffer: Buffer, originalname: string}|null} file - The upload held in memory.
 * @param {{alt_text?: string, title?: string}} details - The checked description and title.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {{now?: Date, makeId?: function(): string, pixelLimit?: number}} [options] - The moment, the new name and the pixel limit, for tests.
 * @returns {Promise<object>} The stored file (or the library's copy of it), or why not (400, 409, 503).
 */
async function upload(file, details, actor, { now = new Date(), makeId = crypto.randomUUID, pixelLimit = LIMITS.PIXELS } = {}) {
  const setup = storageProblem();
  if (setup) return setup;
  const buffer = file && Buffer.isBuffer(file.buffer) ? file.buffer : null;
  if (!buffer || !buffer.length) return refuse(SAY.choose);
  if (DANGEROUS_NAME.test(String(file.originalname || "").replace(/^.*[\\/]/, ""))) return refuse(SAY.badName);
  const kind = kindOf(buffer);
  if (kind === "svg") return refuse(SAY.svg);
  if (!kind) return refuse(SAY.notAllowed);
  if (kind === "pdf" && buffer.length > LIMITS.PDF_BYTES) return refuse(SAY.pdfTooLarge);
  if (kind !== "pdf" && buffer.length > LIMITS.IMAGE_BYTES) return refuse(SAY.pictureTooLarge);
  const picture = kind === "pdf" ? null : await openPicture(buffer, pixelLimit);
  if (picture && picture.problem) return picture.problem;

  const hash = crypto.createHash("sha256").update(buffer).digest("hex");
  const known = await sameFileOf(hash);
  if (known) return offered(known);

  const made = picture ? await copiesOf(buffer, picture, pixelLimit) : { copies: [{ width: null, height: null, body: buffer }] };
  if (made.problem) return made.problem;
  const wall = siteNow(now);
  const id = makeId();
  const folder = `${FOLDER}/${wall.slice(0, 4)}/${wall.slice(5, 7)}`;
  const files = made.copies.map((copy) => ({
    ...copy,
    key: picture ? `${folder}/${id}-${copy.width}.webp` : `${folder}/${id}.pdf`,
    contentType: picture ? WEBP : PDF,
    cacheControl: CACHE,
  }));
  const stored = await s3.putObjects(files);
  if (stored.error) return fail(503, "storage", SAY.storage);

  const keys = files.map((f) => f.key);
  const widest = files[files.length - 1];
  const record = {
    key: widest.key,
    url: s3.publicUrl(widest.key),
    mime: widest.contentType,
    bytes: widest.body.length,
    width: widest.width,
    height: widest.height,
    hash,
    sizes: picture ? JSON.stringify(files.map((f) => ({ width: f.width, height: f.height, key: f.key, url: s3.publicUrl(f.key), bytes: f.body.length }))) : null,
    alt: details.alt_text || "",
    title: details.title || "",
    by: actor.id,
    now: wall,
  };
  let saved;
  try {
    saved = await withNamedLock(LOCK, BUSY, async () => {
      const raced = await sameFileOf(hash);
      return raced ? { raced } : { id: insertIdOf(await run(SQL.INSERT, record)) };
    });
  } catch (error) {
    await takeBack(keys);
    throw error;
  }
  if (saved.status === "0" || saved.raced) await takeBack(keys);
  if (saved.status === "0") return saved;
  if (saved.raced) return offered(saved.raced);

  await log.writeActivity({ user: actor.user, logType: "Builder media uploaded", description: `Media ${saved.id}: ${record.key} uploaded by admin ${actor.id}`, oldData: null, newData: { media: saved.id, key: record.key, mime_type: record.mime, bytes: record.bytes, title: record.title } });
  const row = await readRow(saved.id);
  return ok(picture ? "Picture uploaded." : "PDF uploaded.", "builder_media", { ...shape(row), duplicate: false });
}

/**
 * Changes a file's description and title; a field left out keeps its value.
 *
 * @param {number} id - The file.
 * @param {{alt_text?: string, title?: string}} details - The checked change.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @returns {Promise<object>} The file as stored, or why not (404, 409).
 */
function change(id, details, actor) {
  return withNamedLock(LOCK, BUSY, async () => {
    const before = await readRow(id);
    if (!before) return notFound();
    const was = { alt_text: before.alt_text || "", title: before.title || "" };
    const next = { alt_text: details.alt_text ?? was.alt_text, title: details.title ?? was.title };
    await run(SQL.CHANGE, { id, alt: next.alt_text, title: next.title });
    await log.writeActivity({ user: actor.user, logType: "Builder media details changed", description: `Media ${id}: description and title changed by admin ${actor.id}`, oldData: was, newData: next });
    return ok("Details saved.", "builder_media", shape(await readRow(id)));
  });
}

/**
 * Hides a file from the library. Its files stay, so pages and older versions that show it keep working.
 *
 * @param {number} id - The file.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {{now?: Date}} [options] - The moment, for tests.
 * @returns {Promise<object>} The file as stored, or why not (404, 409).
 */
function hide(id, actor, { now = new Date() } = {}) {
  return withNamedLock(LOCK, BUSY, async () => {
    const before = await readRow(id);
    if (!before) return notFound();
    if (wallOrNull(before.deleted_date)) return ok("This is already hidden.", "builder_media", shape(before));
    await run(SQL.HIDE, { id, now: siteNow(now) });
    await log.writeActivity({ user: actor.user, logType: "Builder media hidden", description: `Media ${id}: hidden from the media library by admin ${actor.id}`, oldData: { hidden: false }, newData: { hidden: true } });
    return ok("Hidden from the media library. Pages that use it keep showing it.", "builder_media", shape(await readRow(id)));
  });
}

/**
 * Shows a hidden file in the library again.
 *
 * @param {number} id - The file.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @returns {Promise<object>} The file as stored, or why not (404, 409).
 */
function show(id, actor) {
  return withNamedLock(LOCK, BUSY, async () => {
    const before = await readRow(id);
    if (!before) return notFound();
    if (!wallOrNull(before.deleted_date)) return ok("This is already in the media library.", "builder_media", shape(before));
    await run(SQL.SHOW, { id });
    await log.writeActivity({ user: actor.user, logType: "Builder media shown", description: `Media ${id}: shown in the media library again by admin ${actor.id}`, oldData: { hidden: true }, newData: { hidden: false } });
    return ok("Shown in the media library again.", "builder_media", shape(await readRow(id)));
  });
}

/**
 * The LIKE pattern that finds a file in page content: its unique id, so a page pointing at any of its copies is
 * found; for a name without one, the name without its width and extension. Escaped with "!".
 *
 * @param {string} key - The file's storage key.
 * @returns {string} The pattern.
 */
function usedPattern(key) {
  const text = String(key);
  const found = UNIQUE_ID.exec(text);
  const core = found ? found[1] : text.replace(/(?:-\d+)?\.[a-z0-9]+$/i, "");
  return `%${core.replace(/[!%_]/g, (c) => `!${c}`)}%`;
}

/**
 * The pages, templates and parts that show a file: in their live content, their open draft or a scheduled version.
 *
 * @param {number} id - The file.
 * @returns {Promise<object>} Where it is used, or 404.
 */
async function whereUsed(id) {
  const row = await readRow(id);
  if (!row) return notFound();
  const replacements = { pattern: usedPattern(row.storage_key) };
  const [mains, open] = await Promise.all([rowsOf(SQL.USED_MAIN, replacements), rowsOf(SQL.USED_VERSIONS, replacements)]);
  const byMain = new Map();
  const useOf = (found) => {
    const key = Number(found.id);
    if (!byMain.has(key)) byMain.set(key, { kind: found.kind, key: found.entry_key, name: found.name, in_bin: Boolean(wallOrNull(found.deleted_date)), live: false, draft: null, scheduled: [] });
    return byMain.get(key);
  };
  for (const found of mains) useOf(found).live = true;
  for (const found of open) {
    const use = useOf(found);
    if (found.state === "draft") use.draft = Number(found.version_no);
    else use.scheduled.push(Number(found.version_no));
  }
  const used = [...byMain.values()].map((use) => ({ ...use, scheduled: use.scheduled.sort((a, b) => a - b) }));
  used.sort((a, b) => Number(a.in_bin) - Number(b.in_bin) || String(a.name).localeCompare(String(b.name), "en-AU", { sensitivity: "base" }) || String(a.key).localeCompare(String(b.key)));
  const n = used.length;
  const message = n === 0 ? "Not used on any page, template or part." : `Used on ${n} ${n === 1 ? "page, template or part" : "pages, templates or parts"}.`;
  return ok(message, "builder_media_used", { id: Number(row.id), used, note: NOTE });
}

/**
 * The SQL for a page of the library: newest first unless asked otherwise, always ending on the id so a page
 * never repeats or skips a file.
 *
 * @param {{state?: string, type?: string, search?: string}} filters - The checked filters.
 * @param {{sort: string, order: string, perPage: number, offset: number}} paging - The checked paging.
 * @returns {{sql: string, countSql: string, replacements: object}} The two statements and their values.
 */
function listQuery(filters, paging) {
  const where = [];
  const replacements = { limit: paging.perPage, offset: paging.offset };
  if (filters.state === "hidden") where.push("deleted_date IS NOT NULL");
  else if (filters.state !== "all") where.push("deleted_date IS NULL");
  if (filters.type === "pdf") where.push(`mime_type = '${PDF}'`);
  else if (filters.type === "picture") where.push(`mime_type <> '${PDF}'`);
  /* Owner, 18 Dec 2026: every word must be found (AND), each anywhere in any field searched (OR). */
  const found = wordGroups(searchWords(filters.search).map((text) => ({ text })), (w) => [`title LIKE ${w.like}`, `alt_text LIKE ${w.like}`]);
  if (found.sql) {
    where.push(found.sql);
    Object.assign(replacements, found.replacements);
  }
  const clause = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  const way = paging.order === "asc" ? "ASC" : "DESC";
  const column = SORTS[paging.sort] || SORTS.uploaded_date;
  return { sql: `${SQL.LIST_SELECT}${clause} ORDER BY ${column} ${way}, id ${way} LIMIT :limit OFFSET :offset`, countSql: `${SQL.LIST_COUNT}${clause}`, replacements };
}

/**
 * A page of the library and the whole count.
 *
 * @param {{state?: string, type?: string, search?: string}} filters - The checked filters.
 * @param {{page: number, perPage: number, offset: number, sort: string, order: string}} paging - The checked paging.
 * @returns {Promise<{rows: object[], total: number, page: number, perPage: number}>} The page.
 */
async function list(filters, paging) {
  const built = listQuery(filters, paging);
  const [found, counted] = await Promise.all([rowsOf(built.sql, built.replacements), rowsOf(built.countSql, built.replacements)]);
  return { rows: found.map(shape), total: Number((counted[0] || {}).total || 0), page: paging.page, perPage: paging.perPage };
}

/**
 * One file of the library.
 *
 * @param {number} id - The file.
 * @returns {Promise<object>} The file, or 404.
 */
async function one(id) {
  const row = await readRow(id);
  return row ? ok("Media file", "builder_media", shape(row)) : notFound();
}

module.exports = { SQL, SORTS, LIMITS, WIDTHS, LOCK, storageProblem, widthsFor, kindOf, usedPattern, listQuery, list, one, upload, change, hide, show, whereUsed };
