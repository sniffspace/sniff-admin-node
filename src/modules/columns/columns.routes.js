const express = require("express");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const { validate } = require("../../middlewares/validate.middleware");
const { role, preference, switchState } = require("./columns.validator");
const controller = require("./columns.controller");

const router = express.Router();
const manage = requirePermission("admins.view", "roles.edit");
router.use(requireAdmin);
router.get("/", controller.mine);
router.put("/me", validate(preference), controller.mine);
router.get("/role/:id", manage, validate(role, "params"), controller.role);
router.put("/role/:id", manage, validate(role, "params"), validate(preference), controller.role);
router.put("/settings", requirePermission("admins.view", "settings.edit"), validate(switchState), controller.settings);

module.exports = router;
