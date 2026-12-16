const { createHash } = require("node:crypto");
const { QueryTypes } = require("sequelize");
const { sequelize } = require("../../bootstrap/database");
const { fields, keys, rules } = require("./site-config.validator");
const listingKeys = ["space_photo_min_count", "space_photo_max_count", "space_max_dogs_min"];
const peerKeys = new Map([["space_photo_min_count", "space_photo_max_count"], ["space_photo_max_count", "space_photo_min_count"]]);

/**
 * Reads only the latest row per supported key, matching the customer site's configuration reader.
 * @param {string[]} selected - Keys from the server catalogue.
 * @returns {Promise<Map>} Current configuration rows by exact key.
 */
async function read(selected) {
  const [rows] = await sequelize.query(
    "SELECT id, config_key, config_value FROM dtm_configuration WHERE id IN (SELECT MAX(id) FROM dtm_configuration WHERE config_key IN (:keys) GROUP BY config_key) ORDER BY id DESC",
    { replacements: { keys: selected } },
  );
  const current = new Map();
  for (const row of rows) {
    if (selected.includes(row.config_key) && !current.has(row.config_key)) current.set(row.config_key, row);
  }
  return current;
}

/**
 * Reads just the host listing limits for the admin space editor, leaving deployment fallbacks to the caller.
 * @returns {Promise<object>} Valid whole numbers, omitting an inconsistent pair of photo limits.
 */
async function readListingLimits() {
  let current;
  try {
    current = await read(listingKeys);
  } catch (error) {
    if ((error.original?.code ?? error.parent?.code ?? error.code) === "ER_NO_SUCH_TABLE") return {};
    throw error;
  }
  const limits = {};
  for (const key of listingKeys) {
    const { error, value } = rules.get(key).validate(current.get(key)?.config_value);
    if (!error) limits[key] = Number(value);
  }
  if (limits.space_photo_min_count > limits.space_photo_max_count) {
    const { space_max_dogs_min } = limits;
    return space_max_dogs_min === undefined ? {} : { space_max_dogs_min };
  }
  return limits;
}

/**
 * Shapes a public setting without exposing row IDs, arbitrary database labels or invalid stored values.
 * @param {object} field - Server-owned metadata.
 * @param {Map} current - Current database rows, including the companion photo limit where applicable.
 * @returns {object} Public setting with an opaque revision for conditional updates.
 */
function describe(field, current) {
  const row = current.get(field.key);
  const peerKey = peerKeys.get(field.key);
  const peer = current.get(peerKey);
  const revision = createHash("sha256").update(JSON.stringify([row.id, field.key, row.config_value, peer?.id, peer?.config_value])).digest("hex");
  const { error, value } = rules.get(field.key).validate(row.config_value);
  const setting = { ...field, value: error ? null : value, revision };
  if (peerKey) {
    const bound = rules.get(peerKey).validate(peer?.config_value);
    if (bound.error) setting.locked_reason = "The other photo limit needs a valid value first.";
    else if (field.key === "space_photo_min_count") setting.max = Number(bound.value);
    else setting.min = Number(bound.value);
  }
  return setting;
}

/**
 * Lists editable public settings that already exist on this installation.
 * @returns {Promise<object[]>} Safe rows in the order shown in the admin.
 */
async function list() {
  const current = await read(keys);
  return fields.filter(field => current.has(field.key)).map(field => describe(field, current));
}

/**
 * Replaces one reviewed value and rejects stale updates, including a change between the read and write.
 * @param {string} key - Allowlisted setting key.
 * @param {object} change - Validated value and previous revision.
 * @returns {Promise<object>} The saved setting or a failure code for the editor.
 */
async function save(key, { revision, value }) {
  const field = fields.find(item => item.key === key);
  if (!field) return { failure: "missing" };
  const peerKey = peerKeys.get(key);
  const current = await read(peerKey ? [key, peerKey] : [key]);
  const row = current.get(key);
  if (!row) return { failure: "missing" };
  const before = describe(field, current);
  if (before.revision !== revision) return { failure: "conflict" };
  if (before.locked_reason) return { failure: "limits", message: before.locked_reason };
  if (field.kind === "integer" && (Number(value) < before.min || Number(value) > before.max)) {
    return { failure: "limits", message: "Enter a whole number from " + before.min + " to " + before.max + "." };
  }
  if (before.value === null && !value) return { failure: "replacement" };
  if (before.value === value) return { setting: before, changed: false };

  // Check both photo limits in a single statement so concurrent saves cannot reverse the range.
  const peer = current.get(peerKey);
  const replacements = { id: row.id, key, previous: row.config_value, value };
  const [, affected] = peer
    ? await sequelize.query(
      "UPDATE dtm_configuration AS target JOIN dtm_configuration AS peer ON peer.id = :peerId AND peer.config_key = :peerKey SET target.config_value = :value WHERE target.id = :id AND target.config_key = :key AND target.config_value = :previous AND peer.config_value = :peerValue",
      { type: QueryTypes.UPDATE, replacements: { ...replacements, peerId: peer.id, peerKey, peerValue: peer.config_value } },
    )
    : await sequelize.query(
      "UPDATE dtm_configuration SET config_value = :value WHERE id = :id AND config_key = :key AND CAST(CONVERT(config_value USING utf8mb4) AS BINARY) = CAST(CONVERT(:previous USING utf8mb4) AS BINARY)",
      { type: QueryTypes.UPDATE, replacements },
    );
  if (affected !== 1) return { failure: "conflict" };
  current.set(key, { ...row, config_value: value });
  const related = peer ? describe(fields.find(item => item.key === peerKey), current) : undefined;
  return { setting: describe(field, current), related, changed: true };
}

module.exports = { list, save, readListingLimits };
