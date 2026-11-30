// /api/identity-access - the access code that unlocks a customer's real email,
// mobile, surname and bank details (the old admin's own gate). Every admin may
// ask for their own code; what they can then SEE is still decided by each
// screen's own permission.
const express = require("express");
const { validate } = require("../../middlewares/validate.middleware");
const { requireAdmin } = require("../../middlewares/auth.middleware");
const v = require("./identity.validator");
const controller = require("./identity.controller");

const router = express.Router();
router.use(requireAdmin);

router.get("/", controller.current);
router.post("/start", controller.start);
router.post("/verify", validate(v.verify, "body"), controller.verify);
router.post("/resend", validate(v.resend, "body"), controller.resend);
router.post("/close", controller.close);

module.exports = router;
