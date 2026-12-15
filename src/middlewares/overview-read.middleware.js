const response = require("../helpers/response.helper");

// Separate lanes prevent a long export or rapid pointer movement from excluding page reads.
const limits = { users: 2, visits: 2, export: 1, bank: 2 };
const pending = new Map();

/**
 * Caps concurrent expensive reads after the route's permission and validation checks.
 * @param {keyof typeof limits} lane - The family of report queries.
 * @param {Function} handler - A controller that awaits the complete database operation.
 * @returns {Function} An Express controller with no unbounded waiting queue.
 */
function limitedRead(lane, handler) {
  if (!Object.hasOwn(limits, lane) || typeof handler !== "function") throw new TypeError("Unknown report or missing controller");
  return async (req, res, next) => {
    const count = pending.get(lane) ?? 0;
    if (count >= limits[lane]) {
      res.setHeader("Retry-After", "2");
      return response.error(res, "This report is busy. Please try again in a few seconds.", 429, "overview_busy");
    }
    pending.set(lane, count + 1);
    try {
      return await handler(req, res, next);
    } finally {
      // Aborting a browser request may leave its SQL running. Wait for the controller itself.
      pending.set(lane, pending.get(lane) - 1);
    }
  };
}

module.exports = { limitedRead };
