// Dashboard - the controller: reads the checked request, calls the helper and
// sends the answer. URLs, permissions and validation are in dashboard.routes.js.
const response = require("../../helpers/response.helper");
const helper = require("./dashboard.helper");
const locationMap = require('./dashboard.map');
const identityAccess = require('../../services/identity-access.service');

// GET /
const summary = async (req, res) => {
  const q = req.validQuery;
  const data = await helper.summary({ period: q.period, from: q.from, to: q.to, state: q.state, refresh: q.refresh === "1" });
  return response.success(res, "Dashboard", "dashboard", data);
};

// GET /income
const income = async (req, res) => {
  const q = req.validQuery;
  const data = await helper.income({ ...q, refresh: q.refresh === "1" });
  return response.success(res, "Income by month", "dashboard_income", data);
};

/**
 * Serves filtered counts and public locality centres for the dashboard map.
 *
 * @param {object} req - The authenticated request with validated dashboard filters.
 * @param {object} res - The Express response.
 * @returns {Promise<object>} The map data envelope.
 */
const map = async (req, res) => {
  const q = req.validQuery;
  const data = await helper.activityMap({ ...q, refresh: q.refresh === '1' });
  return response.success(res, 'Space locations', 'dashboard_map', data);
};

/**
 * Sends dashboard filter choices without running a reporting query.
 *
 * @param {object} req - The authorised dashboard request.
 * @param {object} res - The Express response.
 * @returns {object} The filter options.
 */
const options = (req, res) => response.success(res, 'Dashboard filters', 'dashboard_options', helper.filterOptions);

/** Returns the selected role's map records and exact pagination, with private address reads gated per session. */
const mapRecords = async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const data = await locationMap.records(req.validQuery, req.admin.permissions, identityAccess.isRevealed(req.adminAuthId));
  if (!data) return response.error(res, 'Your role does not include these records.', 403, 'permission');
  return response.success(res, 'Mapped records', 'dashboard_map_records', data);
};

module.exports = {
  options,
  mapRecords,
  map,
  summary,
  income,
};
