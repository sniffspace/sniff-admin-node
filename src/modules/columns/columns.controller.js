const response = require("../../helpers/response.helper");
const log = require("../../helpers/log.helper");
const { PERMISSIONS } = require("../../config/permissions");
const access = require("../access/access.helper");
const store = require("./columns.store");

const denied = res => response.error(res, "Your role cannot change this view.", 403, "permission");
const unavailable = res => response.error(res, "Column preferences are unavailable. Please try again.", 503, "columns_unavailable");

/**
 * Records the scope of a confirmed change without logging row values.
 * @param {object} req - Validated admin request.
 * @param {string} description - The affected view and target.
 * @returns {Promise<void>} Audit delivery never invalidates a committed preference.
 */
async function record(req, description) {
  try {
    await log.writeActivity({ user: req.adminUser, logType: "Admin column visibility", description, newData: req.validBody });
  } catch {
    // The preference was already saved.
  }
}

/**
 * Checks the actor and the role before reading or changing defaults.
 * @param {object} req - Authenticated request.
 * @param {object} res - API response.
 * @param {number} [roleId] - The target role for a shared default.
 * @returns {Promise<object>} Standard response with the current preference snapshot.
 */
async function handle(req, res, roleId) {
  try {
    const actor = req.admin;
    let allowed = actor.permissions;
    if (roleId) {
      const result = await access.getRole(roleId);
      if (result.status !== "1") return response.error(res, "This role is no longer available.", 404, "not_found");
      const role = result.data.role;
      allowed = role.full_access ? PERMISSIONS : role.permissions;
      if (role.access_type === "exclude" || allowed.some(key => !actor.permissions.includes(key))) return denied(res);
    }
    const choice = req.validBody;
    const permission = choice?.list.split(":")[0];
    if (choice && !allowed.includes(permission)) return denied(res);
    const scope = roleId ? "role" : "user";
    const owner = roleId || actor.id;
    const state = await store.read(roleId ? 0 : actor.id, roleId || actor.role.id, allowed,
      choice && store.prefix(scope, owner) + choice.list);
    if (!state) return response.error(res, "No more lists can be saved for this view.", 409, "column_limit");
    if (roleId) state.personal = {};
    if (choice) {
      if (!state.enabled) return response.error(res, "Column visibility is switched off. Refresh the page.", 409, "columns_disabled");
      const layer = roleId ? state.defaults : state.personal;
      await store.save(scope, owner, choice);
      if (choice.hidden === null) delete layer[choice.list];
      else layer[choice.list] = choice.hidden;
      await record(req, (roleId ? "Role " + roleId : "My view") + " · " + choice.list);
    }
    return response.success(res, choice ? "Columns saved." : "Column visibility", "column_visibility", state);
  } catch {
    return unavailable(res);
  }
}

exports.mine = (req, res) => handle(req, res);
exports.role = (req, res) => handle(req, res, req.validParams.id);
exports.settings = async (req, res) => {
  try {
    const { enabled } = req.validBody;
    await store.switchVisibility(enabled);
    await record(req, enabled ? "Column visibility enabled" : "Column visibility disabled");
    return response.success(res, "Column visibility updated.", "column_visibility", { enabled });
  } catch {
    return unavailable(res);
  }
};
