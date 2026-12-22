// Environment rules, checked once at boot and testable on their own.
//
// NODE_ENV gates everything (sends, rate limits, error detail), so it must be
// EXACTLY one of three spellings - "prod", "Development" or an empty value is
// refused at start-up rather than silently treated as development.
const NODE_ENVS = Object.freeze(["development", "test", "production"]);

const nodeEnv = (env = process.env) => String(env.NODE_ENV ?? "");

const assertNodeEnv = (env = process.env) => {
  const value = nodeEnv(env);
  if (!NODE_ENVS.includes(value)) {
    throw new Error(
      `NODE_ENV must be exactly one of ${NODE_ENVS.join(" | ")}; got ${JSON.stringify(value)}. ` +
        "Set it in .env (see .env.example) and start again.",
    );
  }
  return value;
};

const isProduction = (env = process.env) => nodeEnv(env) === "production";
const isTest = (env = process.env) => nodeEnv(env) === "test";

// Keys the server cannot run without. Reported together so one restart fixes
// all of them, not one per restart. Every address the service talks to comes
// from here - nothing is written into the code.
const REQUIRED_KEYS = Object.freeze([
  "DB_HOST",
  "DB_NAME",
  "DB_USER",
  "ADMIN_SESSION_SECRET",
  "LARAVEL_BASE_URL",
  "MAIL_FROM",
]);

const missingRequiredKeys = (env = process.env) =>
  REQUIRED_KEYS.filter((key) => String(env[key] ?? "").trim() === "");

// The Laravel encryption service has no HTTPS on staging (owner fact
// 2026-10-20). In production an http:// address is refused unless the owner
// says so explicitly with LARAVEL_ALLOW_HTTP=1 - the same rule as the app.
const laravelUrlProblem = (env = process.env) => {
  const raw = String(env.LARAVEL_BASE_URL ?? "").trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return `LARAVEL_BASE_URL is not a valid address: ${JSON.stringify(raw)}.`;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "LARAVEL_BASE_URL must start with http:// or https://.";
  if (isProduction(env) && url.protocol === "http:" && String(env.LARAVEL_ALLOW_HTTP ?? "") !== "1") {
    return "LARAVEL_BASE_URL is http:// in production; set LARAVEL_ALLOW_HTTP=1 if that is intended.";
  }
  return null;
};

const assertRequiredKeys = (env = process.env) => {
  const missing = missingRequiredKeys(env);
  if (missing.length) {
    throw new Error(`Missing required environment keys: ${missing.join(", ")} (see .env.example).`);
  }
  if (isProduction(env) && String(env.ADMIN_SESSION_SECRET).length < 32) {
    throw new Error("ADMIN_SESSION_SECRET must be at least 32 characters in production.");
  }
  const laravel = laravelUrlProblem(env);
  if (laravel) throw new Error(laravel);
};

// "a, b ,c" -> ["a", "b", "c"]; blanks dropped; trailing slashes removed so
// "http://x/" and "http://x" are the same origin.
const corsOrigins = (env = process.env) =>
  String(env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter(Boolean);

const positiveInt = (value, fallback) => {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
};

/**
 * The port this admin server listens on: PORT, else 3004.
 *
 * @returns {number} The port.
 */
const adminPort = () => positiveInt(process.env.PORT, 3004);

/**
 * Explains why the server could not open its port, in words an operator can act on. Without this the
 * HTTP server's own "error" event reaches the uncaught handler, which prints a Node stack and exits -
 * so a second copy of the API (nodemon restarting while another copy already holds the port) looked
 * like "[nodemon] app crashed" with no stated reason, while every admin screen answered
 * "Something went wrong".
 *
 * @param {NodeJS.ErrnoException|null|undefined} error - The error the HTTP server emitted.
 * @param {number} port - The port the server tried to open.
 * @returns {string} The single line to print before exiting.
 */
const listenProblem = (error, port) => {
  const code = error && error.code;
  if (code === "EADDRINUSE") {
    return `[admin-api] port ${port} is already in use - another copy of the admin API is still running. `
      + `Stop that one (or set PORT in .env to a free port) and start again.`;
  }
  if (code === "EACCES") {
    return `[admin-api] port ${port} is not allowed for this user - opening it needs extra rights. `
      + `Set PORT in .env to a port above 1024.`;
  }
  const detail = error && error.message ? error.message : String(error);
  return `[admin-api] could not open port ${port}: ${detail}`;
};

module.exports = {
  NODE_ENVS,
  REQUIRED_KEYS,
  assertNodeEnv,
  assertRequiredKeys,
  missingRequiredKeys,
  laravelUrlProblem,
  corsOrigins,
  isProduction,
  isTest,
  positiveInt,
  adminPort,
  listenProblem,
};
