const { sequelize } = require('../../bootstrap/database');
const { withNamedLock } = require('../../helpers/lock.helper');
const { siteNow } = require('../../helpers/clock.helper');
const { identity } = require('../../services/identity.service');
const { showsReal, isPending, listIdentity, listIdentityNotice } = require('../../helpers/list-identity.helper');
const log = require('../../helpers/log.helper');
const { insertIdOf } = require('../finance/finance.helper');

const ok = (message, type, data) => ({ status: '1', code: 200, message, type, data });
const fail = (code, type, message) => ({ status: '0', code, type, message });
const like = (value) => `%${String(value).replace(/[\\%_]/g, '\\$&')}%`;
const sorts = Object.freeze({ id: 'a.id', alert_name: 'a.alert_name', alert_postcode: 'a.alert_postcode', suburb: 'a.suburb', state: 'a.state', postcode_distance: 'CAST(a.postcode_distance AS UNSIGNED)', created_date: 'a.created_date', owner_name: 'u.firstname' });
const select = async (sql, replacements = {}, transaction) => (await sequelize.query(sql, { replacements, ...(transaction ? { transaction } : {}) }))[0];
const shape = (r, lookup, revealed) => {
  const real = revealed && lookup?.ok ? lookup.byId.get(Number(r.user_id)) : null;
  return {
    id: Number(r.id), user_id: Number(r.user_id), alert_name: r.alert_name || '', alert_address: r.address || '',
    alert_postcode: r.alert_postcode || '', postcode_distance: r.postcode_distance === null || r.postcode_distance === '' ? null : Number(r.postcode_distance),
    suburb: r.suburb || '', state: r.state || '', latitude: r.latitude ? Number(r.latitude) : null,
    longitude: r.longitude ? Number(r.longitude) : null, created_date: r.created_date || null, updated_date: r.updated_date || null,
    owner_name: [r.firstname, revealed ? real?.lastname : r.lastname].filter(Boolean).join(' ') || `Customer ${r.user_id}`,
    owner_email: revealed ? (real?.email ?? null) : (r.email || null),
    identity: revealed ? (lookup?.ok ? (real ? 'revealed' : 'missing') : 'unavailable') : 'masked',
  };
};
const lookupFor = (rows, revealed) => revealed ? identity.lookup(rows.map((r) => r.user_id), { exact: true }) : null;

async function list(q, paging, revealed = false) {
  const where = ['1=1'];
  const replacements = {};
  if (q.owner_id) { where.push('a.user_id = :owner_id'); replacements.owner_id = q.owner_id; }
  if (q.state) { where.push('LOWER(a.state) = LOWER(:state)'); replacements.state = q.state; }
  if (q.postcode) { where.push('a.alert_postcode = :postcode'); replacements.postcode = q.postcode; }
  if (q.distance_min) { where.push('CAST(a.postcode_distance AS UNSIGNED) >= :distance_min'); replacements.distance_min = q.distance_min; }
  if (q.distance_max) { where.push('CAST(a.postcode_distance AS UNSIGNED) <= :distance_max'); replacements.distance_max = q.distance_max; }
  if (q.created_from) { where.push('a.created_date >= :created_from'); replacements.created_from = q.created_from; }
  if (q.created_to) { where.push('a.created_date < DATE_ADD(:created_to, INTERVAL 1 DAY)'); replacements.created_to = q.created_to; }
  const terms = String(q.search || '').trim().split(/\s+/).filter(Boolean).slice(0, 10);
  let notice = null;
  for (const [i, term] of terms.entries()) {
    replacements[`search${i}`] = like(term);
    const clauses = [`a.alert_name LIKE :search${i} COLLATE utf8mb4_unicode_ci`, `a.alert_postcode LIKE :search${i} COLLATE utf8mb4_unicode_ci`, `a.address LIKE :search${i} COLLATE utf8mb4_unicode_ci`, `a.suburb LIKE :search${i} COLLATE utf8mb4_unicode_ci`, `a.state LIKE :search${i} COLLATE utf8mb4_unicode_ci`, `u.firstname LIKE :search${i} COLLATE utf8mb4_unicode_ci`, `CAST(a.id AS CHAR) LIKE :search${i}`, `CAST(a.user_id AS CHAR) LIKE :search${i}`];
    const found = await identity.search(term, { names: true });
    if (found.ok && found.ids.length) { replacements[`identity${i}`] = found.ids; clauses.push(`a.user_id IN (:identity${i})`); }
    if (!found.ok) notice = 'Identity search is temporarily unavailable. Alert and first-name search still works.';
    where.push(`(${clauses.join(' OR ')})`);
  }
  const from = 'FROM dtm_space_alert a LEFT JOIN dtm_user u ON u.id = a.user_id';
  const condition = where.join(' AND ');
  const [[count]] = await sequelize.query(`SELECT COUNT(*) AS total ${from} WHERE ${condition}`, { replacements });
  const order = paging.order === 'asc' ? 'ASC' : 'DESC';
  const sort = sorts[paging.sort] || sorts.id;
  const rows = await select(`SELECT a.*, u.firstname, u.lastname, u.email ${from} WHERE ${condition} ORDER BY ${sort} ${order}, a.id ${order} LIMIT :limit OFFSET :offset`, { ...replacements, limit: paging.limit, offset: paging.offset });
  /* After the access code the owners show real details too (owner, 4 Dec 2026), read as a list's are: one still
     being read - or every one, when the sign-in service cannot be read - keeps the masked copies for that moment. */
  const lookup = revealed ? await identity.forList(rows.map((r) => r.user_id)) : null;
  const row = (r) => (showsReal(revealed, lookup, r.user_id) ? shape(r, lookup, true) : { ...shape(r, null, false), identity: isPending(revealed, lookup, r.user_id) ? 'pending' : 'masked' });
  return { rows: rows.map(row), total: Number(count.total), page: paging.page, perPage: paging.perPage, ...listIdentity(revealed, lookup),
    notice: [notice, rows.length ? listIdentityNotice(revealed, lookup) : null].filter(Boolean).join(' ') || null };
}
async function one(id, revealed = false) {
  const [row] = await select('SELECT a.*, u.firstname, u.lastname, u.email FROM dtm_space_alert a LEFT JOIN dtm_user u ON u.id = a.user_id WHERE a.id = :id LIMIT 1', { id });
  if (!row) return fail(404, 'not_found', 'That space alert does not exist.');
  return ok('Space alert', 'space_alert', shape(row, await lookupFor([row], revealed), revealed));
}
async function resolvePlace(body) {
  const token = body.postcode || body.alert_address;
  const rows = await select('SELECT postcode, location, state, latitude, longitude FROM dtm_postcode WHERE postcode = :token OR location = :token ORDER BY (UPPER(TRIM(location)) = UPPER(TRIM(:suburb))) DESC, id LIMIT 1', { token, suburb: body.suburb || body.alert_address });
  const found = rows[0];
  if (!found || !/^\d{4}$/.test(String(found.postcode))) return null;
  if (body.suburb && String(found.location || '').trim().toLowerCase() !== body.suburb.trim().toLowerCase()) return null;
  if (body.state && String(found.state || '').trim().toLowerCase() !== body.state.trim().toLowerCase()) return null;
  const donor = (!Number(found.latitude) || !Number(found.longitude)) ? (await select('SELECT latitude, longitude FROM dtm_postcode WHERE postcode = :postcode AND latitude IS NOT NULL AND longitude IS NOT NULL AND latitude <> 0 AND longitude <> 0 LIMIT 1', { postcode: found.postcode }))[0] : found;
  return { postcode: String(found.postcode), suburb: found.location || '', state: found.state || '', latitude: donor?.latitude || '', longitude: donor?.longitude || '' };
}
async function save(id, body, actor) {
  const ownerId = id ? null : Number(body.user_id);
  return withNamedLock(`space-alert-admin:${id || ownerId}`, 'This alert is being changed. Try again in a moment.', async () => {
    const old = id ? (await select('SELECT * FROM dtm_space_alert WHERE id = :id LIMIT 1', { id }))[0] : null;
    if (id && !old) return fail(404, 'not_found', 'That space alert does not exist.');
    const userId = old ? Number(old.user_id) : ownerId;
    if (!old) {
      const [user] = await select('SELECT id FROM dtm_user WHERE id = :user_id LIMIT 1', { user_id: userId });
      if (!user) return fail(404, 'owner_missing', 'Choose an existing customer for this alert.');
    }
    const place = await resolvePlace(body);
    if (!place) return fail(400, 'space_alert_location', 'Please choose a suburb or postcode from the list.');
    const distance = String(Number(body.postcode_distance));
    const duplicate = await select('SELECT id FROM dtm_space_alert WHERE user_id = :user_id AND alert_postcode = :postcode AND CAST(postcode_distance AS UNSIGNED) = :distance AND id <> :id LIMIT 1', { user_id: userId, postcode: place.postcode, distance: Number(distance), id: id || 0 });
    if (duplicate.length) return fail(409, 'space_alert_duplicate', 'This customer already has an alert for this area and distance.');
    const fields = { user_id: userId, alert_name: body.alert_name, alert_postcode: place.postcode, postcode_distance: distance, address: body.alert_address, suburb: place.suburb, state: place.state, latitude: place.latitude, longitude: place.longitude, now: siteNow(), admin_id: actor.id };
    const result = await sequelize.transaction(async (transaction) => {
      if (id) {
        await sequelize.query('UPDATE dtm_space_alert SET alert_name=:alert_name, alert_postcode=:alert_postcode, postcode_distance=:postcode_distance, address=:address, suburb=:suburb, state=:state, latitude=:latitude, longitude=:longitude, updated_date=:now, updated_by=:admin_id WHERE id=:id AND user_id=:user_id', { replacements: { ...fields, id }, transaction });
        return id;
      }
      return insertIdOf(await sequelize.query('INSERT INTO dtm_space_alert (user_id, alert_name, alert_postcode, postcode_distance, address, suburb, state, latitude, longitude, created_date) VALUES (:user_id, :alert_name, :alert_postcode, :postcode_distance, :address, :suburb, :state, :latitude, :longitude, :now)', { replacements: fields, transaction }));
    });
    await log.writeActivity({ user: actor.user, logType: id ? 'Space alert updated' : 'Space alert created', description: `Space alert ${result} for customer ${userId}`, oldData: old ? { id, alert_name: old.alert_name, alert_postcode: old.alert_postcode, postcode_distance: old.postcode_distance } : null, newData: { id: result, user_id: userId, alert_name: fields.alert_name, alert_postcode: fields.alert_postcode, postcode_distance: fields.postcode_distance } });
    return ok(id ? 'Space alert updated.' : 'Space alert created.', 'space_alert_saved', { id: result });
  });
}
async function remove(id, actor) {
  return withNamedLock(`space-alert-admin:${id}`, 'This alert is being changed. Try again in a moment.', async () => {
    const [row] = await select('SELECT id, user_id, alert_name FROM dtm_space_alert WHERE id = :id LIMIT 1', { id });
    if (!row) return fail(404, 'not_found', 'That space alert does not exist.');
    await sequelize.query('DELETE FROM dtm_space_alert WHERE id = :id', { replacements: { id } });
    await log.writeActivity({ user: actor.user, logType: 'Space alert deleted', description: `Space alert ${id} for customer ${row.user_id}`, oldData: { id, user_id: row.user_id, alert_name: row.alert_name } });
    return ok('Space alert deleted.', 'space_alert_deleted', { id });
  });
}
module.exports = { list, one, save, remove, sorts, resolvePlace };
