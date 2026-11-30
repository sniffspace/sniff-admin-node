// One global limiter in front of /api (the same shape as sniff-node's), plus a
// stricter one for sign-in. Skipped in a test run so suites never trip it.
const rateLimit = require("express-rate-limit");
const response = require("../helpers/response.helper");

const skipInTests = () => process.env.NODE_ENV === "test" || process.env.SKIP_RATE_LIMIT === "true";

const limiter = ({ windowMs, max, message }) =>
  rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipInTests,
    handler: (req, res) => response.error(res, message, 429, "rate_limit"),
  });

const createGlobalRateLimiter = () =>
  limiter({
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000),
    max: Number(process.env.RATE_LIMIT_MAX || 600),
    message: "Too many requests. Please wait a moment and try again.",
  });

const createSignInRateLimiter = () =>
  limiter({
    windowMs: Number(process.env.SIGNIN_RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000),
    max: Number(process.env.SIGNIN_RATE_LIMIT_MAX || 20),
    message: "Too many sign-in attempts. Please wait 15 minutes and try again.",
  });

module.exports = { createGlobalRateLimiter, createSignInRateLimiter };
