const { createHash, randomUUID } = require("node:crypto");
const Joi = require("joi");
const { QueryTypes } = require("sequelize");
const { sequelize } = require("../../bootstrap/database");
const response = require("../../helpers/response.helper");
const { siteNow } = require("../../helpers/clock.helper");
const log = require("../../helpers/log.helper");
const pdfFile = require("./pages.brochures.pdf");

const fields = {
  title: Joi.string().trim().max(255).pattern(/^[^\x00-\x1f<>\x7f-\x9f\u0100-\uffff]+$/).required()
    .messages({ "string.pattern.base": "Use a title the brochure list can store, without tags, emoji or control characters." }),
  download_url: Joi.string().trim().max(255).required().label("PDF address"),
  image: Joi.string().trim().max(100).allow("").default("").label("Cover picture"),
  file_size: Joi.string().trim().pattern(/^(?:0|[1-9]\d{0,2})(?:\.\d{1,2})?$/).required().label("File size")
    .messages({ "string.pattern.base": "Use a size from 0.01 to 999.99 MB, with up to two decimal places." }),
};
const create = Joi.object(fields);
const revision = Joi.string().hex().length(64).required();
const update = Joi.object({ ...fields, revision });
const upload = Joi.object({ title: fields.title, image: fields.image });
const replace = upload.keys({ revision });
const visibility = Joi.object({ archived: Joi.boolean().strict().required(), revision });
const params = Joi.object({ id: Joi.number().integer().positive().max(2147483647).required() });
const type = "page_brochures";
const mb = 1024 * 1024;

/**
 * Checks new public addresses without fetching a remote file or accepting temporary credentials.
 * @param {string} value - Proposed stored URL.
 * @param {RegExp} extension - Allowed extension for this file.
 * @returns {boolean} Whether the address is suitable for publication.
 */
function accepts(value, extension) {
  if (!/^https:\/\/[^\s\\<>?#@]+$/i.test(value) || !/^[\x21-\x7e]+$/.test(value)) return false;
  try {
    const url = new URL(value);
    return Boolean(url.hostname && !url.username && !url.password && extension.test(url.pathname));
  } catch {
    return false;
  }
}

/**
 * Translates the visitor table's byte count and issues a revision that ignores download counter changes.
 * @param {object} row - Current public brochure.
 * @returns {object} The fields used by the page editor.
 */
function describe(row) {
  const { id, name, file_name, thumbimage, size } = row;
  const values = [id, name, file_name, thumbimage, size];
  // Existing editors have already received a five-field revision. Add the marker only once it exists.
  if (row.visibility != null) values.push(row.visibility);
  return {
    id: Number(id), title: name, download_url: file_name, image: thumbimage || "",
    file_size: String(Number((size / mb).toFixed(2))),
    revision: createHash("sha256").update(JSON.stringify(values)).digest("hex"),
  };
}

/**
 * Reads public fields in the same order as the visitor's brochure shelf.
 * @returns {Promise<object[]>} Public document records, excluding leads and counters.
 */
async function catalogue() {
  return sequelize.query(
    "SELECT b.id AS id, b.name, b.file_name, b.thumbimage, b.size, CAST(b.size AS CHAR) AS size_text, " +
    "marker.id AS marker_id, marker.config_value AS visibility FROM dtm_brochure AS b " +
    "LEFT JOIN dtm_configuration AS marker ON marker.id = (SELECT MAX(c.id) FROM dtm_configuration AS c " +
    "WHERE c.config_key = CONCAT('admin.brochure.archive.', b.id)) ORDER BY id ASC", {
    type: QueryTypes.SELECT, replacements: {},
  });
}

/**
 * Reads a marker separately from the document's download counter.
 * @param {object} row - Current catalogue entry.
 * @returns {boolean} Whether the entry is hidden.
 */
const archived = row => row?.visibility?.startsWith("1:") === true;

/**
 * Keeps the existing rows contract limited to public records for older editors.
 * @param {object[]} records - Current catalogue and visibility flags.
 * @returns {object} Separate public and archived shelves.
 */
function shelves(records) {
  const result = { rows: [], archived: [] };
  for (const row of records) result[archived(row) ? "archived" : "rows"].push(describe(row));
  return result;
}

// Each write compares both the document and the latest visibility marker in one statement.
// Compare like bytes for accented Latin-1 names and UTF-8 connection parameters.
const sameDocument = "BINARY CONVERT(b.name USING utf8mb4) = BINARY CONVERT(:previousName USING utf8mb4) " +
  "AND BINARY CONVERT(b.file_name USING utf8mb4) = BINARY CONVERT(:previousPdf USING utf8mb4) " +
  "AND BINARY CONVERT(b.thumbimage USING utf8mb4) <=> BINARY CONVERT(:previousImage USING utf8mb4) " +
  "AND CAST(b.size AS CHAR) = :previousSize";
const sameVisibility = "newer.id IS NULL AND COALESCE(marker.id, 0) = :markerId AND marker.config_value <=> :previousVisibility";
const newerMarker = "LEFT JOIN dtm_configuration AS newer ON newer.config_key = marker.config_key AND newer.id > marker.id ";

/**
 * Binds the last displayed document and marker. Download counts may change independently.
 * @param {object} row - Prior database values.
 * @returns {object} Parameters shared by editing and archiving.
 */
function expected(row) {
  return {
    id: row.id, previousName: row.name, previousPdf: row.file_name, previousImage: row.thumbimage,
    previousSize: row.size_text, key: "admin.brochure.archive." + row.id,
    markerId: row.marker_id || 0, previousVisibility: row.visibility ?? null,
  };
}

/**
 * Archives or restores a document without changing its historical row, leads, counter or public file.
 * @param {object} previous - Revision checked by the editor.
 * @param {boolean} hide - Whether the document should leave the shelf.
 * @returns {Promise<number>} The document ID or zero for a concurrent edit.
 */
async function setVisibility(previous, hide) {
  const replacements = { ...expected(previous), visibility: (hide ? "1:" : "0:") + randomUUID(), created: siteNow() };
  const [, count] = previous.marker_id
    ? await sequelize.query(
      "UPDATE dtm_configuration AS marker JOIN dtm_brochure AS b ON b.id = :id " + newerMarker +
      "SET marker.config_value = :visibility WHERE marker.config_key = :key AND " + sameVisibility + " AND " + sameDocument,
      { replacements, type: QueryTypes.UPDATE })
    : await sequelize.query(
      "INSERT INTO dtm_configuration (config_name, config_key, config_value, created_date) " +
      "SELECT 'Brochure visibility', :key, :visibility, :created FROM dtm_brochure AS b " +
      "LEFT JOIN dtm_configuration AS marker ON marker.config_key = :key " +
      "WHERE b.id = :id AND marker.id IS NULL AND " + sameDocument,
      { replacements, type: QueryTypes.INSERT });
  return count ? previous.id : 0;
}

/**
 * Applies a single conditional statement because this legacy table may use MyISAM.
 * @param {object} input - Checked public fields.
 * @param {object} [previous] - Row used to verify the submitted revision.
 * @param {number} [uploadedBytes] - Exact PDF length provided by the upload handler.
 * @returns {Promise<number>} The saved ID or zero on conflict.
 */
async function write(input, previous, uploadedBytes) {
  const { title, download_url: pdf, image, file_size } = input;
  const bytes = uploadedBytes ?? Math.round(Number(file_size) * mb);
  if (!previous) {
    const [id, count] = await sequelize.query(
      "INSERT INTO dtm_brochure (name, file_name, thumbimage, size, created_date, no_of_downloads) " +
      "SELECT :title, :pdf, :image, :bytes, :created, COUNT(*) FROM dtm_brochure AS existing " +
      "WHERE existing.file_name = :pdf HAVING COUNT(*) = 0",
      { type: QueryTypes.INSERT, replacements: { title, pdf, image, bytes, created: siteNow() } },
    );
    return count ? Number(id) : 0;
  }
  const current = describe(previous);
  const unchangedFile = pdf === current.download_url;
  const keepSize = unchangedFile && (uploadedBytes ? uploadedBytes === Number(previous.size) : file_size === current.file_size);
  if (keepSize && title === current.title && image === current.image) return current.id;
  const [, count] = await sequelize.query(
    "UPDATE dtm_brochure AS b LEFT JOIN dtm_brochure AS other ON other.file_name = :pdf AND other.id <> b.id " +
    "LEFT JOIN dtm_configuration AS marker ON marker.config_key = :key " + newerMarker +
    "SET b.name = :title, b.file_name = :pdf, b.thumbimage = :image, b.size = :bytes " +
    "WHERE b.id = :id AND (other.id IS NULL OR :unchangedFile = 1) " +
    "AND " + sameVisibility + " AND " + sameDocument,
    { type: QueryTypes.UPDATE, replacements: {
      ...expected(previous), title, pdf, image: image || null, bytes: keepSize ? previous.size : bytes,
      unchangedFile: Number(unchangedFile),
    } },
  );
  return count ? current.id : 0;
}

/**
 * Lists or publishes brochures independently from a page's draft wording.
 * @param {object} req - Authorised admin request.
 * @param {object} res - Express response.
 * @returns {Promise<object>} The updated shelf or a field-specific failure.
 */
async function handle(req, res) {
  const id = req.validParams?.id;
  const input = req.validBody;
  const changingVisibility = typeof input?.archived === "boolean";
  const action = changingVisibility ? (input.archived ? "archived" : "restored") : "published";
  let saved = 0;
  try {
    const rows = await catalogue();
    if (req.method === "GET") return response.success(res, "Published brochures", type, shelves(rows));
    const previous = id ? rows.find(row => Number(row.id) === id) : undefined;
    if (id && !previous) return response.error(res, "This brochure is no longer available.", 404, type);
    const current = previous && describe(previous);
    const blocked = changingVisibility ? archived(previous) === input.archived : archived(previous);
    if (current && (current.revision !== input.revision || blocked))
      return response.error(res, "This brochure changed. Reopen it before saving.", 409, type);
    if (changingVisibility) {
      saved = await setVisibility(previous, input.archived);
    } else {
      if (input.image && input.image !== current?.image && !accepts(input.image, /\.(?:png|webp|jpe?g|avif)$/i))
        return response.error(res, "Use an HTTPS picture address ending in .jpg, .jpeg, .png, .webp or .avif.", 400, type, { field: "image" });
      const document = req.file && pdfFile.inspect(req.file);
      if (req.file && !document)
        return response.error(res, "Upload a standard PDF without passwords, scripts or attachments. If it uses compressed objects or opening actions, print it to a new PDF and try again.", 400, type, { field: "file" });
      if (document && (document.url.length > 255 || !accepts(document.url, /\.pdf$/i)))
        return response.error(res, "PDF storage is unavailable. Use a public PDF address or try again later.", 503, type);
      const pdf = document ? document.url : input.download_url;
      if (pdf !== current?.download_url && !accepts(pdf, /\.pdf$/i))
        return response.error(res, "Use a public HTTPS address ending in .pdf without a query or fragment.", 400, type, { field: "download_url" });
      if (!document && Number(input.file_size) < 0.01 && (pdf !== current?.download_url || input.file_size !== current?.file_size))
        return response.error(res, "Use a size from 0.01 to 999.99 MB.", 400, type, { field: "file_size" });
      const duplicate = pdf !== current?.download_url && rows.find(row => row.id !== id && row.file_name === pdf);
      if (duplicate)
        return response.error(res, archived(duplicate) ? "That PDF is archived. Restore it from Archived brochures." :
          "That PDF is already published. Edit the existing brochure instead.", 409, type, { field: document ? "file" : "download_url" });
      if (document && !await pdfFile.store(document, req.file.buffer))
        return response.error(res, "The PDF could not be stored. Use a public PDF address or try again later.", 503, type);
      saved = await write({ ...input, download_url: pdf }, previous, document?.bytes);
    }
    if (!saved) return response.error(res, "The list changed or this PDF is already in use. Refresh before trying again.", 409, type);
    await log.writeActivity({ user: req.adminUser, logType: id ? "Update" : "Add", description: "Brochure #" + saved + " " + action });
    return response.success(res, "Brochure " + action + ".", type, { id: saved, ...shelves(await catalogue()) });
  } catch (error) {
    if (saved) return response.success(res, "Brochure " + action + ". Reload to see the latest list.", type, { id: saved, refresh_required: true });
    if (error?.parent?.code === "ER_DUP_ENTRY") return response.error(res, "The list changed. Refresh before trying again.", 409, type);
    return response.error(res, "Published brochures are unavailable. Please try again.", 503, type);
  }
}

module.exports = { create, update, upload, replace, visibility, params, handle };
