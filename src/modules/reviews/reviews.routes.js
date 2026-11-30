// Reviews of every kind: reviews.view to read, reviews.edit to hide, edit or
// delete. The old admin had no review rights, so (permissions.js) these are held
// only by 'all' / 'exclude' roles - a narrow 'selected' role never gains them by
// accident, and the role table is not changed (no DB change).
const express = require("express");
const { validate } = require("../../middlewares/validate.middleware");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const v = require("./reviews.validator");
const controller = require("./reviews.controller");

const router = express.Router();
router.use(requireAdmin);

router.get("/", requirePermission("reviews.view"), validate(v.list, "query"), controller.list);

router.get("/:reviewId", requirePermission("reviews.view"), validate(v.idParam, "params"), controller.getOne);
router.patch("/:reviewId/visibility", requirePermission("reviews.edit"), validate(v.idParam, "params"), validate(v.visibility), controller.setVisible);
router.put("/:reviewId", requirePermission("reviews.edit"), validate(v.idParam, "params"), validate(v.edit), controller.editReview);
router.post("/:reviewId/delete", requirePermission("reviews.edit"), validate(v.idParam, "params"), validate(v.remove), controller.deleteReview);

module.exports = router;
