// The signed-in admin's own profile (old myAdmin's "update profile"). Every admin may read and
// save their OWN row, so no permission is needed beyond being signed in - and no id is taken
// from the request, so no other row can be reached from here.
const express = require("express");
const { validate } = require("../../middlewares/validate.middleware");
const { requireAdmin } = require("../../middlewares/auth.middleware");
const v = require("./profile.validator");
const controller = require("./profile.controller");

const router = express.Router();
router.use(requireAdmin);

router.get("/", controller.get);
router.put("/", validate(v.save), controller.save);

module.exports = router;
