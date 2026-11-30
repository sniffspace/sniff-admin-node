const express = require("express");
const response = require("../../helpers/response.helper");
const { validate } = require("../../middlewares/validate.middleware");
const { requireAdmin } = require("../../middlewares/auth.middleware");
const { createSignInRateLimiter } = require("../../middlewares/rate-limit.middleware");
const authApp = require("../../services/auth-app.service");
const { MSG } = require("./auth.helper");
const schemas = require("./auth.validator");
const controller = require("./auth.controller");

const router = express.Router();
const signInLimiter = createSignInRateLimiter();

/* While the SniffSpace sign-in page is set up it is the only way in (myAdmin's way); the
   admin's own password steps answer where to go instead. */
const ownSignInOnly = (req, res, next) =>
  authApp.enabled() ? response.error(res, MSG.signInElsewhere, 403, "sign_in_elsewhere", { sign_in_url: authApp.signInUrl() }) : next();

// Public: the way back from the SniffSpace sign-in page.
router.post("/auth-app", signInLimiter, validate(schemas.authApp), controller.authApp);

// Public: the admin's own three sign-in steps (rate limited per IP; wrong passwords are also counted per address).
router.post("/sign-in", signInLimiter, ownSignInOnly, validate(schemas.signIn), controller.signIn);
router.post("/verify-code", signInLimiter, ownSignInOnly, validate(schemas.verifyCode), controller.verifyCode);
router.post("/resend-code", signInLimiter, ownSignInOnly, validate(schemas.resendCode), controller.resendCode);

// Signed in.
router.get("/me", requireAdmin, controller.me);
router.post("/sign-out", requireAdmin, controller.signOut);

module.exports = router;
