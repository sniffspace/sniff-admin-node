const express = require("express");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const { validate } = require("../../middlewares/validate.middleware");
const validator = require("./site-config.validator");
const controller = require("./site-config.controller");

const router = express.Router();
router.use(requireAdmin, requirePermission("settings.view"));
router.get("/", validate(validator.query, "query"), controller.list);
router.put("/:key", requirePermission("settings.edit"), validate(validator.params, "params"), validator.update, controller.update);

module.exports = router;
