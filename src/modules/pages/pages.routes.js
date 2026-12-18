// Page manager (owner, 8 Dec 2026): the app's content pages - draft, review, publish.
// pages.view to read; pages.edit to save a draft, publish, discard, restore and upload a picture.
const express = require("express");
const multer = require("multer");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const { validate } = require("../../middlewares/validate.middleware");
const response = require("../../helpers/response.helper");
const v = require("./pages.validator");
const controller = require("./pages.controller");
const { IMAGE_MAX_BYTES } = require("./pages.helper");

/** One picture under "file" (plus the "path" field), refused in plain words when it is too large. */
const onePicture = (req, res, next) =>
  multer({ storage: multer.memoryStorage(), limits: { fileSize: IMAGE_MAX_BYTES, files: 1, fields: 2, fieldSize: 1024 } }).single("file")(req, res, (error) => {
    if (!error) return next();
    return response.error(res, error.code === "LIMIT_FILE_SIZE" ? "The picture is too large. The limit is 5 MB." : "That file could not be read. Please choose one picture and try again.", 400, "file");
  });

const router = express.Router();
router.use(requireAdmin);
router.get("/", requirePermission("pages.view"), validate(v.list, "query"), controller.list);
const brochures = require("./pages.brochures");
const pdf = require("./pages.brochures.pdf");
/**
 * Requires an address and size only for linked documents. Uploads supply both on the server.
 * @param {object} req - Authorised request with an optional document.
 * @param {object} res - Express response.
 * @param {Function} next - Continue with a validated publication.
 * @returns {void} Continues or sends a field error.
 */
const validateBrochure = (req, res, next) => {
  const edit = Boolean(req.validParams?.id);
  const schema = req.file ? (edit ? brochures.replace : brochures.upload) : (edit ? brochures.update : brochures.create);
  return validate(schema)(req, res, next);
};
router.get("/brochure/items", requirePermission("pages.view"), brochures.handle);
router.post("/brochure/items", requirePermission("pages.edit"), pdf.readFile, validateBrochure, brochures.handle);
router.put("/brochure/items/:id", requirePermission("pages.edit"), validate(brochures.params, "params"), pdf.readFile, validateBrochure, brochures.handle);
router.put("/brochure/items/:id/visibility", requirePermission("pages.edit"), validate(brochures.params, "params"), validate(brochures.visibility), brochures.handle);
const faq = require("./pages.faq");
router.get("/home/faqs", requirePermission("pages.view"), validate(faq.query,"query"), faq.handle);
router.get("/home/faqs/:id", requirePermission("pages.view"), validate(faq.params,"params"), faq.handle);
router.put("/home/faqs/:id", requirePermission("pages.edit"), validate(faq.params,"params"), validate(faq.body), faq.handle);
const seo = require("./pages.seo");
router.get("/:key/seo", requirePermission("pages.view"), validate(v.key, "params"), seo.handle(false));
router.put("/:key/seo", requirePermission("pages.edit"), validate(v.key, "params"), validate(seo.body), seo.handle(false));
/**
 * @openapi
 * /api/pages/{key}/versions/{version}:
 *   get:
 *     summary: Preview published field changes for a registered page
 *     responses:
 *       200: { description: Verified publication }
 *       400: { description: Invalid page or version }
 *       401: { description: Sign in required }
 *       403: { description: Page viewing access required }
 *       404: { description: Unknown or unpublished version }
 *       409: { description: Revision could not be verified }
 */
router.get("/:key/versions/:version", requirePermission("pages.view"), validate(v.revision, "params"), controller.previewRevision);
router.get("/:key", requirePermission("pages.view"), validate(v.key, "params"), controller.one);
router.put("/:key/draft", requirePermission("pages.edit"), validate(v.key, "params"), validate(v.draft), controller.saveDraft);
router.post("/:key/publish", requirePermission("pages.edit"), validate(v.key, "params"), validate(v.token), controller.publish);
router.post("/:key/discard", requirePermission("pages.edit"), validate(v.key, "params"), validate(v.token), controller.discard);
router.post("/:key/restore", requirePermission("pages.edit"), validate(v.key, "params"), validate(v.restore), controller.restore);
router.post("/:key/picture", requirePermission("pages.edit"), validate(v.key, "params"), onePicture, validate(v.picture), controller.picture);

module.exports = router;
