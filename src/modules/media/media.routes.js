// Media (myAdmin's newsroom): media.view to read; media.edit to add, change, show or hide,
// delete and upload. One file per upload, held in memory, size-capped before the helper sees it.
const express = require("express");
const multer = require("multer");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const { validate } = require("../../middlewares/validate.middleware");
const response = require("../../helpers/response.helper");
const v = require("./media.validator");
const controller = require("./media.controller");
const { IMAGE_MAX_BYTES, PDF_MAX_BYTES } = require("./media.helper");

/** One uploaded file under `field`, refused in plain words when it is too large. */
const oneFile = (field, maxBytes, tooLarge) => (req, res, next) =>
  multer({ storage: multer.memoryStorage(), limits: { fileSize: maxBytes, files: 1 } }).single(field)(req, res, (error) => {
    if (!error) return next();
    return response.error(res, error.code === "LIMIT_FILE_SIZE" ? tooLarge : "That file could not be read. Please choose one file and try again.", 400, "file");
  });

const router = express.Router();
router.use(requireAdmin);
router.get("/", requirePermission("media.view"), validate(v.list, "query"), controller.list);
router.get("/:id", requirePermission("media.view"), validate(v.id, "params"), controller.one);
router.post("/", requirePermission("media.edit"), validate(v.create), controller.create);
router.put("/:id", requirePermission("media.edit"), validate(v.id, "params"), validate(v.edit), controller.update);
router.patch("/:id/status", requirePermission("media.edit"), validate(v.id, "params"), validate(v.status), controller.setStatus);
router.post("/:id/delete", requirePermission("media.edit"), validate(v.id, "params"), validate(v.remove), controller.remove);
router.post("/:id/image", requirePermission("media.edit"), validate(v.id, "params"), oneFile("file", IMAGE_MAX_BYTES, "The picture is too large. The limit is 5 MB."), controller.uploadImage);
router.post("/:id/pdf", requirePermission("media.edit"), validate(v.id, "params"), oneFile("file", PDF_MAX_BYTES, "The PDF is too large. The limit is 10 MB."), controller.uploadPdf);

module.exports = router;
