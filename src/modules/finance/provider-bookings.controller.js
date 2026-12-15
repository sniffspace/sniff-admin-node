const response = require("../../helpers/response.helper");
const { parseListQuery } = require("../../helpers/pagination.helper");
const { outOfTime } = require("../logs/logs.queries");
const { SORTS } = require("./provider-bookings.queries");
const { report } = require("./provider-bookings.helper");

/**
 * Serves a read-only snapshot without requesting payments or triggering a provider sync.
 *
 * @param {object} req - Authenticated admin request with checked filters.
 * @param {object} res - Express response.
 * @returns {Promise<object>} The paginated report or a controlled error.
 */
async function list(req, res) {
  const query = req.validQuery;
  const paging = parseListQuery(query, { sortable: Object.keys(SORTS), defaultSort: "booking_date", defaultOrder: "desc" });
  res.setHeader("Cache-Control", "no-store");
  try {
    const visits = req.admin.permissions?.includes("bookings.view") === true;
    const revealed = visits && require("../../services/identity-access.service").isRevealed(req.adminAuthId);
    const result = await report(query, paging, { visits, revealed });
    if (!result) return response.error(res, "Provider booking details are not available yet. Please try again later.", 503, "provider_sync_unavailable");
    return response.list(res, "Provider bookings", "provider_bookings", { ...result, page: paging.page, perPage: paging.perPage });
  } catch (error) {
    if (outOfTime(error) || error.name === "SequelizeConnectionAcquireTimeoutError") {
      return response.error(res, "This report took too long. Narrow the date range or enter a booking reference and try again.", 503, "too_slow");
    }
    if (error.code === "UNSAFE_REPORT_AMOUNT") {
      return response.error(res, "These amounts cannot be shown accurately. Please choose a smaller date range.", 503, "amount_out_of_range");
    }
    throw error;
  }
}

module.exports = { list };
