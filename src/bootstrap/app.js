// The Express application: security headers, CORS allow-list, JSON parsing,
// /health outside /api, the rate limiter and every module under /api, then a
// 404 in the envelope and the one error handler. Exported without listening so
// tests drive it with supertest.
const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
require("express-async-errors");

const { corsOrigins, positiveInt } = require("../config/env");
const { createGlobalRateLimiter } = require("../middlewares/rate-limit.middleware");
const { requireAdmin } = require("../middlewares/auth.middleware");
const errorHandler = require("../middlewares/error.middleware");
const response = require("../helpers/response.helper");
const healthController = require("../modules/health/health.controller");
const apiRoutes = require("../routes");

const app = express();

app.set("trust proxy", positiveInt(process.env.TRUST_PROXY, 0));
app.disable("x-powered-by");

app.use(helmet());

// Browser access only from the admin's own origins. A request with no Origin
// (curl, a monitor, server-to-server) is not a CORS request and passes through.
const buildCorsOptions = () => {
  const allowed = new Set(corsOrigins());
  return {
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      return callback(null, allowed.has(origin.replace(/\/+$/, "")));
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
    maxAge: 600,
  };
};
app.use(cors(buildCorsOptions()));

app.get("/health", healthController.getHealth);

// The Page manager saves a whole page's changes at once, formatting included (a legal page has
// up to 800 fields). Its own parser reads up to 4 MB; the stored draft is capped at 2 MB by the
// module itself. Every other route keeps 1 MB (the parser below skips a body already read).
// requireAdmin first: a visitor with no valid sign-in is refused before a 4 MB / 8 MB body is read. (The routers'
// own requireAdmin then skips - it already ran for this request.)
app.use("/api/pages", requireAdmin, express.json({ limit: "4mb" }));
// The page builder saves a whole page as one JSON value: up to 8 MB a request (design section 9.3);
// the stored page is capped at 12 MB by the module itself, and a larger page is sent in parts.
app.use("/api/builder", requireAdmin, express.json({ limit: "8mb" }));
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false, limit: "1mb" }));

app.use("/api", createGlobalRateLimiter());
app.use("/api", apiRoutes);

app.use((req, res) => response.error(res, "The page or action you asked for does not exist.", 404, "not_found"));

app.use(errorHandler);

module.exports = app;
