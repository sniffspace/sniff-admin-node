// Media (myAdmin's newsroom module, owner 30 Nov 2026): the press items the customer app shows on
// its "News room" page - a title, a publish date, a picture, and either a link to the article or an
// uploaded PDF. Table dtm_newsroom, the same rows the app and the old admin read.
//
// Files: the app serves a picture from <its media folder>/newsroom and a PDF from
// <its media folder>/pdf/newsroom, so an upload is written there (APP_MEDIA_DIR). A replaced or
// deleted item's old files are left on disk: another row, a cached page or the old site may still
// point at them, and a stray file costs nothing while a missing one breaks a page.
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { numberMatches, searchWords, wordGroups } = require("../../helpers/search.helper");
const sharp = require("sharp");
const { sequelize } = require("../../bootstrap/database");
const { siteNow } = require("../../helpers/clock.helper");
const { withNamedLock } = require("../../helpers/lock.helper");
const { dayOrNull, wallText } = require("../../helpers/db-date.helper");
const log = require("../../helpers/log.helper");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const COLUMNS = "id, name, mediaurl, mediatype, publishdate, description, image_name, image_title, image_alt, sort_order, status, created_date, updated_date";
const SORTS = Object.freeze({ id: "id", name: "name", publish_date: "publishdate", sort_order: "sort_order", enabled: "status" });
const BUSY = "Someone else is changing media items right now. Please try again in a moment.";
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const PDF_MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES = new Map([[".jpg", "jpeg"], [".jpeg", "jpeg"], [".png", "png"], [".webp", "webp"]]);

const text = (value) => (value === null || value === undefined ? "" : String(value).trim());
// The app server, which serves the pictures and PDFs from its media folder. Not BACKEND_BASE_URL, which on
// this admin server is its OWN address (email templates); owner, 8 Dec 2026: "rename to LIVE_BACKEND_BASE_URL".
const baseUrl = () => text(process.env.LIVE_BACKEND_BASE_URL).replace(/\/+$/, "");
const fileOf = (value) => path.posix.basename(text(value).replace(/\\/g, "/"));
const publicUrl = (folder, name) => (fileOf(name) && baseUrl() ? `${baseUrl()}/media/${folder}/${encodeURIComponent(fileOf(name))}` : null);

/** The folder the customer app serves its media from, or null when this server has not been told. */
const mediaDir = () => {
  const dir = text(process.env.APP_MEDIA_DIR);
  return dir ? path.resolve(dir) : null;
};

const shape = (r) => {
  const pdf = Number(r.mediatype) === 2;
  const stored = text(r.mediaurl);
  const link = !pdf && /^https?:\/\//i.test(stored) ? stored : "";
  return {
    id: Number(r.id),
    name: text(r.name),
    media_type: pdf ? "pdf" : "link",
    link,
    pdf_name: pdf ? fileOf(stored) : "",
    /* Where "Read" goes in the app: the article, or the uploaded PDF. */
    url: pdf ? publicUrl("pdf/newsroom", stored) : link || null,
    publish_date: dayOrNull(r.publishdate),
    description: r.description === null || r.description === undefined ? "" : String(r.description),
    description_has_markup: /<[a-z!/][^>]*>/i.test(String(r.description || "")),
    image_name: fileOf(r.image_name),
    image_url: publicUrl("newsroom", r.image_name),
    image_title: text(r.image_title),
    image_alt: text(r.image_alt),
    sort_order: Number(r.sort_order || 0),
    enabled: String(r.status) === "1",
    created: wallText(r.created_date) || null,
    updated: wallText(r.updated_date) || null,
  };
};

/**
 * One page of media items.
 *
 * @param {{search?: string, status?: string}} q - The validated filters.
 * @param {{sort: string, order: string, limit: number, offset: number, page: number, perPage: number}} paging - From parseListQuery.
 * @returns {Promise<object>} The rows and the total.
 */
async function list(q, paging) {
  const where = [];
  const replacements = {};
  const search = text(q.search);
  /* Owner, 18 Dec 2026: every word must be found, each anywhere in the name; a number is also the id. */
  const found = wordGroups(searchWords(search).map((word) => ({ text: word })), (w) => [`name LIKE ${w.like}`, ...numberMatches(["id"], w.num, w.like)]);
  if (found.sql) {
    where.push(found.sql);
    Object.assign(replacements, found.replacements);
  }
  if (q.status === "enabled") where.push("status = '1'");
  if (q.status === "disabled") where.push("(status IS NULL OR status <> '1')");
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const column = SORTS[paging.sort] || "id";
  const dir = paging.order === "asc" ? "ASC" : "DESC";
  const [[count]] = await sequelize.query(`SELECT COUNT(*) AS total FROM dtm_newsroom ${clause}`, { replacements });
  const [rows] = await sequelize.query(
    `SELECT ${COLUMNS} FROM dtm_newsroom ${clause} ORDER BY ${column} ${dir}, id DESC LIMIT :limit OFFSET :offset`,
    { replacements: { ...replacements, limit: paging.limit, offset: paging.offset } },
  );
  return { rows: rows.map(shape), total: Number(count?.total || 0), page: paging.page, perPage: paging.perPage };
}

const find = async (id, options = {}) => {
  const [rows] = await sequelize.query(`SELECT ${COLUMNS} FROM dtm_newsroom WHERE id = :id LIMIT 1${options.lock ? " FOR UPDATE" : ""}`, { replacements: { id }, transaction: options.transaction });
  return rows[0] || null;
};

/** GET /:id */
async function one(id) {
  const row = await find(id);
  return row ? ok("Media item", "media_item", { ...shape(row), uploads_ready: Boolean(mediaDir()) }) : fail(404, "not_found", "That media item does not exist.");
}

/**
 * The description to store. Text an admin types must not hold < or > (the site's free-text rule);
 * the old admin's editor stored HTML, and an item whose old text is left untouched keeps it as it is,
 * so opening an old item to fix its date never fails on text nobody changed.
 */
const descriptionFor = (typed, stored) => {
  const value = typed === undefined || typed === null ? "" : String(typed);
  if (stored !== undefined && value === String(stored ?? "")) return { value };
  if (/[<>]/.test(value)) return { error: "The description can't contain < or >." };
  return { value: value.trim() };
};

/** The address to store for a link item; a PDF item's file name is set only by an upload. */
const linkFor = (body, stored) => (body.media_type === "pdf" ? (Number(stored?.mediatype) === 2 ? text(stored.mediaurl) : "") : text(body.link));

const actorOf = (actor) => ({ user: actor.user, id: actor.id });

/** POST / */
async function create(body, actor) {
  const description = descriptionFor(body.description);
  if (description.error) return fail(400, "validation", description.error);
  const result = await withNamedLock("admin-newsroom-write", BUSY, () =>
    sequelize.transaction(async (transaction) => {
      /* The id and the next sort position are read under the lock: staging and live differ on whether
         this old table numbers its own rows, so the id is always given. */
      const [[next]] = await sequelize.query("SELECT COALESCE(MAX(id), 0) + 1 AS id, COALESCE(MAX(sort_order), 0) + 1 AS sort_order FROM dtm_newsroom FOR UPDATE", { transaction });
      const now = siteNow();
      const row = {
        id: Number(next.id), name: body.name, mediaurl: linkFor(body, null), mediatype: body.media_type === "pdf" ? 2 : 1, publishdate: body.publish_date,
        description: description.value, image_name: "", image_title: body.image_title || "", image_alt: body.image_alt || "",
        sort_order: body.sort_order ?? Number(next.sort_order), status: body.enabled ? "1" : "0", created_date: now, updated_date: now, user_id: actor.id,
      };
      await sequelize.query(
        `INSERT INTO dtm_newsroom (id, name, mediaurl, mediatype, publishdate, description, image_name, image_title, image_alt, gallery_image, sort_order, status, created_date, updated_date, user_id)
         VALUES (:id, :name, :mediaurl, :mediatype, :publishdate, :description, :image_name, :image_title, :image_alt, '', :sort_order, :status, :created_date, :updated_date, :user_id)`,
        { replacements: row, transaction },
      );
      return row;
    }),
  );
  if (result.status === "0") return result;
  await log.writeActivity({ user: actorOf(actor).user, logType: "Media item created", description: `Media item ${result.id} "${result.name}" created by admin ${actor.id}`, newData: { id: result.id, name: result.name, status: result.status } });
  return ok("The media item was added. Add its picture next.", "media_created", { id: result.id });
}

/** PUT /:id */
async function update(id, body, actor) {
  const result = await withNamedLock("admin-newsroom-write", BUSY, () =>
    sequelize.transaction(async (transaction) => {
      const before = await find(id, { transaction, lock: true });
      if (!before) return fail(404, "not_found", "That media item does not exist.");
      const description = descriptionFor(body.description, before.description);
      if (description.error) return fail(400, "validation", description.error);
      const row = {
        id, name: body.name, mediaurl: linkFor(body, before), mediatype: body.media_type === "pdf" ? 2 : 1, publishdate: body.publish_date, description: description.value,
        image_title: body.image_title || "", image_alt: body.image_alt || "", sort_order: body.sort_order ?? Number(before.sort_order || 0), status: body.enabled ? "1" : "0", updated_date: siteNow(),
      };
      await sequelize.query(
        `UPDATE dtm_newsroom SET name = :name, mediaurl = :mediaurl, mediatype = :mediatype, publishdate = :publishdate, description = :description,
           image_title = :image_title, image_alt = :image_alt, sort_order = :sort_order, status = :status, updated_date = :updated_date WHERE id = :id`,
        { replacements: row, transaction },
      );
      return { before, row };
    }),
  );
  if (result.status === "0") return result;
  await log.writeActivity({
    user: actor.user, logType: "Media item updated", description: `Media item ${id} updated by admin ${actor.id}`,
    oldData: { name: result.before.name, status: String(result.before.status), publishdate: dayOrNull(result.before.publishdate) },
    newData: { name: result.row.name, status: result.row.status, publishdate: result.row.publishdate },
  });
  return ok("The media item was saved.", "media_updated", { id });
}

/** PATCH /:id/status */
async function setStatus(id, enabled, actor) {
  const before = await find(id);
  if (!before) return fail(404, "not_found", "That media item does not exist.");
  await sequelize.query("UPDATE dtm_newsroom SET status = :status, updated_date = :now WHERE id = :id", { replacements: { id, status: enabled ? "1" : "0", now: siteNow() } });
  await log.writeActivity({ user: actor.user, logType: enabled ? "Media item enabled" : "Media item disabled", description: `Media item ${id} ${enabled ? "enabled" : "disabled"} by admin ${actor.id}`, oldData: { status: String(before.status) }, newData: { status: enabled ? "1" : "0" } });
  return ok(enabled ? "The item is shown in the app again." : "The item is hidden from the app.", "media_status", { id, enabled });
}

/** POST /:id/delete */
async function remove(id, actor) {
  const before = await find(id);
  if (!before) return fail(404, "not_found", "That media item does not exist.");
  await sequelize.query("DELETE FROM dtm_newsroom WHERE id = :id", { replacements: { id } });
  await log.writeActivity({ user: actor.user, logType: "Media item deleted", description: `Media item ${id} "${text(before.name)}" deleted by admin ${actor.id}`, oldData: { id, name: text(before.name), image_name: text(before.image_name), mediaurl: text(before.mediaurl) } });
  return ok("The media item was deleted.", "media_deleted", { id });
}

const safeStem = (name) => text(name).replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "").replace(/\s+/g, "-").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 60) || "file";
const NOT_SET_UP = "File uploads are not set up on this server yet (APP_MEDIA_DIR is missing). The item's other details can still be saved.";

/**
 * Writes an uploaded file into the app's media folder and points the item at it.
 *
 * @param {number} id - The media item.
 * @param {"image"|"pdf"} kind - Which file this is.
 * @param {{originalname: string, mimetype: string, buffer: Buffer}} file - The upload held in memory.
 * @param {object} actor - The signed-in admin.
 * @returns {Promise<object>} The outcome and the new file's name and address.
 */
async function upload(id, kind, file, actor) {
  const dir = mediaDir();
  if (!dir) return fail(503, "uploads_not_set_up", NOT_SET_UP);
  if (!file || !file.buffer || !file.buffer.length) return fail(400, "file", kind === "pdf" ? "Please choose a PDF to upload." : "Please choose a picture to upload.");
  const original = text(file.originalname).replace(/^.*[\\/]/, "");
  const extension = path.extname(original).toLowerCase();
  if (/\.(?:php\d?|phtml|js|html?|svg|exe|bat|cmd|sh|ps1)\./i.test(original)) return fail(400, "file", "That file name is not allowed.");

  let data;
  let stored;
  let folder;
  if (kind === "pdf") {
    if (extension !== ".pdf" || file.buffer.subarray(0, 5).toString("latin1") !== "%PDF-") return fail(400, "file", "Only a PDF file can be uploaded here.");
    data = file.buffer;
    folder = path.join("pdf", "newsroom");
    stored = `${safeStem(original)}-${crypto.randomBytes(4).toString("hex")}.pdf`;
  } else {
    const format = IMAGE_TYPES.get(extension);
    if (!format) return fail(400, "file", "Only JPG, PNG or WEBP pictures are allowed.");
    try {
      /* Re-encoded, so what is stored is a picture and nothing else; never larger than 1600 px. */
      const image = sharp(file.buffer).rotate().resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true });
      data = await (format === "png" ? image.png() : format === "webp" ? image.webp({ quality: 86 }) : image.jpeg({ quality: 86 })).toBuffer();
    } catch {
      return fail(400, "file", "That file is not a valid picture. Please upload a JPG, PNG or WEBP picture.");
    }
    folder = "newsroom";
    stored = `${safeStem(original)}-${crypto.randomBytes(4).toString("hex")}${extension === ".jpeg" ? ".jpg" : extension}`;
  }

  const before = await find(id);
  if (!before) return fail(404, "not_found", "That media item does not exist.");
  const target = path.join(dir, folder, stored);
  /* The name is built here from safe characters only; this is the last check that it stays inside the folder. */
  if (path.dirname(target) !== path.join(dir, folder)) return fail(400, "file", "That file name is not allowed.");
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, data, { flag: "wx" });

  if (kind === "pdf") await sequelize.query("UPDATE dtm_newsroom SET mediaurl = :stored, mediatype = 2, updated_date = :now WHERE id = :id", { replacements: { id, stored, now: siteNow() } });
  else await sequelize.query("UPDATE dtm_newsroom SET image_name = :stored, updated_date = :now WHERE id = :id", { replacements: { id, stored, now: siteNow() } });
  await log.writeActivity({ user: actor.user, logType: kind === "pdf" ? "Media PDF uploaded" : "Media picture uploaded", description: `Media item ${id}: ${stored} uploaded by admin ${actor.id}`, oldData: { file: kind === "pdf" ? text(before.mediaurl) : text(before.image_name) }, newData: { file: stored } });
  return ok(kind === "pdf" ? "The PDF was uploaded." : "The picture was uploaded.", "media_file", { id, name: stored, url: publicUrl(kind === "pdf" ? "pdf/newsroom" : "newsroom", stored) });
}

module.exports = { list, one, create, update, setStatus, remove, upload, SORTS, IMAGE_MAX_BYTES, PDF_MAX_BYTES };
