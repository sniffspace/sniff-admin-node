const { sequelize } = require('../../bootstrap/database');
const { isoOrNull } = require('../../helpers/db-date.helper');
const { toDisplayText } = require('../../helpers/storedText.helper');

const fields = {
  name: 'Name', breed: 'Breed', gender: 'Gender', weight: 'Weight', size: 'Size', description: 'Profile description',
  birthdate: 'Date of birth', vaccinationdate: 'Vaccination date', dog_image_url: 'Photo', isactive: 'Active status',
  suspend: 'Vaccination suspension', draft: 'Profile status', desexed: 'Desexed', socialisation: 'Socialisation',
  behaviourtraits: 'Behaviour traits', favouriteactivities: 'Favourite activities', energylevel: 'Energy level',
  training_level: 'Training level', dogwaiver: 'Waiver', vaccdetailsurl: 'Vaccination document',
};
const actions = { CREATE: 'Created', UPDATE: 'Edited', DELETE: 'Deleted', ACTIVATE: 'Activated', DEACTIVATE: 'Deactivated' };
const roles = { admin: 'Admin', owner: 'Dog owner', guest: 'Guest', host: 'Host', system: 'System' };

/** Reads changed field names from both the app's snapshots and admin field edits. */
function changedFields(stored) {
  let entry = stored;
  if (typeof entry === 'string') {
    try { entry = JSON.parse(entry); } catch { return []; }
  }
  if (Array.isArray(entry)) entry = entry[0];
  if (!entry || typeof entry !== 'object') return [];
  const before = entry.old || entry.before, after = entry.new || entry.after;
  const keys = before || after ? Object.keys({ ...before, ...after }).filter(key => JSON.stringify(before?.[key]) !== JSON.stringify(after?.[key])) : Object.keys(entry);
  return keys.filter(key => Object.hasOwn(fields, key)).map(key => fields[key]);
}

/**
 * Reads a dog's own audit history and the exact page count in one database snapshot.
 *
 * @param {number} id - The dog row ID from the authenticated route.
 * @param {object} page - The validated page number and size.
 * @param {boolean} revealed - Whether stored free-text summaries can be displayed.
 * @returns {Promise<object|null>} The page, or null when the dog does not exist.
 */
async function history(id, { page, per_page }, revealed) {
  const [result] = await sequelize.query(
    `SELECT /*+ MAX_EXECUTION_TIME(8000) */ totals.n, entries.*
     FROM dtm_dogs dog
     JOIN (SELECT COUNT(*) AS n FROM dtm_dog_logs WHERE dog_id = :id) totals ON 1=1
     LEFT JOIN (SELECT id, actor_role, action, summary, changes, createdAt FROM dtm_dog_logs
                 WHERE dog_id = :id ORDER BY id DESC LIMIT :size OFFSET :offset) entries ON 1=1
     WHERE dog.id = :id ORDER BY entries.id DESC`,
    { replacements: { id, size: per_page, offset: (page - 1) * per_page } },
  );
  if (!result.length) return null;
  const rows = result.filter(row => row.id != null).map(row => {
    const action = actions[row.action] || toDisplayText(row.action, { singleLine: true }).replace(/_/g, ' ');
    const actor = row.actor_role === 'system' && /^admin\b/i.test(row.summary || '') ? 'Admin' : roles[row.actor_role] || 'Unspecified';
    return { id: Number(row.id), action, actor, when: isoOrNull(row.createdAt), changed: changedFields(row.changes),
      summary: revealed ? toDisplayText(row.summary, { singleLine: true }) : null };
  });
  return { rows, page, per_page, total: Number(result[0].n), identity_revealed: Boolean(revealed) };
}

module.exports = { history, changedFields };
