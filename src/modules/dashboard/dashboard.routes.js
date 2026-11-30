const express = require("express");
const { validate } = require("../../middlewares/validate.middleware");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const v = require("./dashboard.validator");
const controller = require("./dashboard.controller");

const router = express.Router();
router.use(requireAdmin, requirePermission("dashboard.view"));

router.get("/", validate(v.summary, "query"), controller.summary);

router.get("/income", validate(v.income, "query"), controller.income);

module.exports = router;
