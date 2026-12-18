const response = require("../../helpers/response.helper");
const log = require("../../helpers/log.helper");
const store = require("./site-config.store");
const { catalogueSearch } = require("../../helpers/search.helper");

/**
 * Loads the public settings catalogue for a permitted administrator.
 * @param {object} req - Authenticated request.
 * @param {object} res - Express response.
 * @returns {Promise<object>} Settings envelope or a safe service error.
 */
async function list(req, res) {
  try {
    const { search, category } = req.validQuery;
    // Only the public catalogue may participate, including in category names and counts.
    const settings = await store.list();
    const groups = [...new Set(settings.map(row => row.group))];
    const matches = catalogueSearch(search);
    const rows = settings.filter(row => (!category || row.group === category) &&
      matches(row.group, row.label, row.help, row.value));
    return response.success(res, "Site settings", "site_config", {
      rows, groups, total: rows.length, available: settings.length,
    });
  } catch {
    return response.error(res, "Site settings are unavailable. Please try again.", 503, "unavailable");
  }
}

/**
 * Saves a single public setting and records the affected field without its contents.
 * @param {object} req - Authenticated and validated request.
 * @param {object} res - Express response.
 * @returns {Promise<object>} Saved setting or a recoverable error.
 */
async function update(req, res) {
  let result;
  try {
    result = await store.save(req.validParams.key, req.validBody);
  } catch {
    return response.error(res, "The setting could not be saved. Please try again.", 503, "unavailable");
  }
  if (result.failure === "missing") return response.error(res, "This setting is no longer available.", 404, "not_found");
  if (result.failure === "conflict") return response.error(res, "Someone else changed this setting. Load the current value before saving.", 409, "conflict");
  if (result.failure === "limits") return response.error(res, result.message, 400, "validation", { field: "value" });
  if (result.failure === "replacement") return response.error(res, "Please enter a replacement value.", 400, "validation", { field: "value" });
  if (result.changed) {
    try {
      await log.writeActivity({ user: req.adminUser, logType: "Site configuration", description: result.setting.label + " updated" });
    } catch {
      // A log outage cannot undo the completed update.
    }
  }
  return response.success(res, result.changed ? "Setting saved." : "This setting is already up to date.", "site_config_saved", {
    setting: result.setting, related: result.related,
  });
}

module.exports = { list, update };
