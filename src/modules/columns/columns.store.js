const { sequelize } = require("../../bootstrap/database");
const { list, hidden } = require("./columns.validator");

const enabled = "admin.columns.enabled";
const prefix = (kind, id) => "admin.columns." + kind + "." + id + ".";

/**
 * Fetches the switch and both levels in one indexed lookup, independent of listing size.
 * @param {number} userId - Signed-in administrator.
 * @param {number} roleId - Session role or authorised target role.
 * @param {string[]} permissions - Permissions effective for this view.
 * @param {string} [candidate] - Fully scoped key of the proposed write.
 * @returns {Promise<object>} Visibility settings with unknown data ignored.
 */
async function read(userId, roleId, permissions, candidate) {
  const personal = prefix("user", userId);
  const role = prefix("role", roleId);
  // Older installations may have duplicate keys. A reset must supersede prior choices and count as one list.
  const [rows] = await sequelize.query(
    `SELECT config_key, config_value FROM dtm_configuration JOIN (
      SELECT MAX(id) AS latest_id FROM dtm_configuration
      WHERE config_key = :enabled OR config_key LIKE :personal OR config_key LIKE :role
      GROUP BY config_key
    ) AS scoped ON dtm_configuration.id = scoped.latest_id`,
    { replacements: { enabled, personal: personal + "%", role: role + "%" } }
  );
  const result = { enabled: true, personal: {}, defaults: {} };
  if (candidate) {
    // Include reset markers and retired lists without exposing them in the response.
    const scope = userId ? personal : role;
    const stored = rows.filter(row => row.config_key.startsWith(scope));
    if (stored.length >= 128 && !stored.some(row => row.config_key === candidate)) return null;
  }
  const allowed = new Set(permissions);
  for (const { config_key: key, config_value: value } of rows) {
    if (key === enabled) {
      result.enabled = value !== "0";
      continue;
    }
    const own = key.startsWith(personal);
    if (!own && !key.startsWith(role)) continue;
    const name = key.slice((own ? personal : role).length);
    if (!allowed.has(name.split(":")[0]) || list.validate(name).error) continue;
    try {
      const fields = JSON.parse(value);
      if (Array.isArray(fields) && !hidden.validate(fields, { convert: false }).error) {
        (own ? result.personal : result.defaults)[name] = fields;
      }
    } catch {
      // An invalid optional setting must never prevent the table from opening.
    }
  }
  return result;
}

/**
 * Stores an atomic replacement under a dedicated unique configuration key.
 * @param {string} key - Server-owned key, scoped to an administrator or role.
 * @param {string} value - A switch, column key array or the inheritance marker.
 * @returns {Promise<void>} Resolves once MySQL accepts the complete value.
 */
async function write(key, value) {
  await sequelize.query(
    "INSERT INTO dtm_configuration (config_name, config_key, config_value, created_date) VALUES ('Admin column visibility', :key, :value, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE config_value = :value",
    { replacements: { key, value } }
  );
}

/**
 * Persists only keys. A null value inherits defaults, while an empty array deliberately shows all.
 * @param {string} kind - User or role.
 * @param {number} id - Authorised target.
 * @param {object} choice - Validated table and hidden keys.
 * @returns {Promise<void>} Resolves when saved.
 */
function save(kind, id, choice) {
  return write(prefix(kind, id) + choice.list, JSON.stringify(choice.hidden));
}

module.exports = { read, save, prefix, switchVisibility: value => write(enabled, value ? "1" : "0") };
