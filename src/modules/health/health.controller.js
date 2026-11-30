// GET /health - the ONLY address an uptime monitor may call. It sits outside
// /api on purpose (nothing under /api is free: auth, rate limit, activity log).
// 200 only when the database answers `SELECT 1` within HEALTH_DB_TIMEOUT_MS,
// else 503. It is unauthenticated, so it never states version, env or host.
const database = require("../../bootstrap/database");

const timeoutMs = () => Number(process.env.HEALTH_DB_TIMEOUT_MS || 2000);

const withTimeout = (promise, ms) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("health check timed out")), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });

exports.getHealth = async (req, res) => {
  try {
    await withTimeout(database.ping(), timeoutMs());
    return res.status(200).json({ status: "ok" });
  } catch (error) {
    console.error(`[health] database check failed: ${error && error.message}`);
    return res.status(503).json({ status: "down" });
  }
};
