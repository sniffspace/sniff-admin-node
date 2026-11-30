// The searchable pickers behind the list filters (owner, 26 Nov 2026: "guest id host id or space id
// text field ki jagah select2 ... api se load"). Any role that can read one of the lists may search;
// a picker is a list, so it stays masked even after the access code.
const express = require("express");
const { validate } = require("../../middlewares/validate.middleware");
const { requireAdmin, requireAnyPermission } = require("../../middlewares/auth.middleware");
const { options: optionsQuery } = require("../coupons/coupons.validator");
const controller = require("./options.controller");

const LIST_READERS = ["bookings.view", "reviews.view", "dogs.view", "spaces.view", "customers.view", "chat.view", "finance.view", "discounts.view", "alerts.view"];

const router = express.Router();
router.use(requireAdmin);

router.get("/hosts", requireAnyPermission("spaces.view"), validate(optionsQuery, "query"), controller.hosts);
router.get("/customers", requireAnyPermission(...LIST_READERS), validate(optionsQuery, "query"), controller.customers);
router.get("/spaces", requireAnyPermission(...LIST_READERS), validate(optionsQuery, "query"), controller.spaces);

module.exports = router;
