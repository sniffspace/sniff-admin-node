const { finishSearchPage, wordsWithPeople, wordGroups, searchWords } = require('../../helpers/search.helper');
const { customerRollIds, customerSql, notDeletedSql } = require('../../helpers/customer-rule.helper');
const { sequelize } = require('../../bootstrap/database');
const { withNamedLock } = require('../../helpers/lock.helper');
const { siteNow } = require('../../helpers/clock.helper');
const { insertIdOf, dayOf } = require('../finance/finance.helper');
const log = require('../../helpers/log.helper');
const { identity } = require('../../services/identity.service');
const { showsReal, listIdentity, listIdentityNotice } = require('../../helpers/list-identity.helper');

const ok = (message, type, data) => ({ status: '1', code: 200, message, type, data });
const fail = (code, type, message) => ({ status: '0', code, type, message });
const select = async (sql, replacements = {}, transaction) => (await sequelize.query(sql, { replacements, ...(transaction ? { transaction } : {}) }))[0];
// The eight fields the space picker has always searched (the old spacePhraseSql), now word by word.
const SPACE_FIELDS = ['s.name', 's.suburb', 's.postcode', 's.state', 's.address', 's.streetName', 's.city', 'u.firstname'];
const like = (value) => `%${String(value).replace(/[\\%_]/g, '\\$&')}%`;
const bookingCount = `(SELECT COUNT(*) FROM dtm_booking b WHERE b.discount_id = d.id AND LOWER(TRIM(COALESCE(b.discount_type, ''))) IN ('coupon', 'coupen', 'book_again', ''))`;
const maskCode = (value) => String(value || '').length > 4 ? `•••• ${String(value).slice(-4)}` : '••••';
const statusSql = `CASE WHEN d.status <> '1' THEN 1 WHEN d.start_date > :today THEN 2 WHEN d.end_date < :today THEN 3 WHEN d.no_of_coupen_use > 0 AND ${bookingCount} >= d.no_of_coupen_use THEN 4 ELSE 5 END`;
const sorts = Object.freeze({ id: 'd.id', coupon: 'd.coupon', coupen_type: 'd.coupen_type', discount: 'CAST(d.discount AS DECIMAL(12,2))', start_date: 'd.start_date', end_date: 'd.end_date', no_of_coupen_use: 'd.no_of_coupen_use', totalused: 'totalused', status: statusSql });
const summary = (r, today, revealed = false) => {
  const totalused = Number(r.totalused || 0);
  const cap = Number(r.no_of_coupen_use || 0);
  const active = String(r.status) === '1';
  const start = dayOf(r.start_date) || '';
  const end = dayOf(r.end_date) || '';
  const state = !active ? 'inactive' : start > today ? 'upcoming' : end < today ? 'expired' : cap > 0 && totalused >= cap ? 'exhausted' : 'active';
  return { id: Number(r.id), coupon: revealed ? r.coupon : maskCode(r.coupon), identity: revealed ? 'revealed' : 'masked', discount_liability: Number(r.discount_liability), coupen_type: Number(r.coupen_type), discount: Number(r.discount), start_date: start, end_date: end, no_of_coupen_use: cap, no_of_coupen_use_user: Number(r.no_of_coupen_use_user || 0), allUser: Number(r.allUser), allSpace: Number(r.allSpace), status: state, enabled: active, totalused };
};
async function options(kind, q, revealed = false) {
  const page = q.page || 1;
  const ids = q.ids ? [...new Set(q.ids.split(',').map(Number))].filter((n) => Number.isInteger(n) && n > 0).slice(0, 500) : [];
  const perPage = ids.length || 25;
  const offset = (page - 1) * perPage;
  const search = String(q.search || '').trim();
  const replacements = { limit: perPage, offset };
  const where = [];
  let notice = null;
  const people = kind === 'customers' || kind === 'hosts';
  if (ids.length) { where.push(`${people ? 'u' : 's'}.id IN (:ids)`); replacements.ids = ids; }
  if (people) {
    const role = customerSql('u', await customerRollIds());
    where.push(role.sql);
    Object.assign(replacements, role.replacements);
    if (!ids.length || kind === 'hosts') where.push(notDeletedSql('u'));
    if (kind === 'hosts') where.push('EXISTS (SELECT 1 FROM dtm_spaces hs WHERE hs.userid = u.id AND hs.is_deleted IS NULL)');
    if (search) {
      /* Owner, 18 Dec 2026: every word must be found, each in the first name, inside the customer number (a word of
         digits, as before) or, through the sign-in index, in the real surname, email or mobile. */
      let partial = false;
      const { words, unavailable } = await wordsWithPeople(search, async (text) => {
        const found = await identity.search(text, { names: true }).catch(() => ({ ok: false }));
        if (found.partial) partial = true;
        return found;
      });
      const found = wordGroups(words, (w) => [`u.firstname LIKE ${w.like} COLLATE utf8mb4_unicode_ci`,
        ...(/^\d+$/.test(w.text) ? [`CAST(u.id AS CHAR) LIKE ${w.like}`] : []), ...(w.people ? [`u.id IN (${w.people})`] : [])]);
      if (found.sql) { where.push(found.sql); Object.assign(replacements, found.replacements); }
      if (unavailable || partial) notice = 'Identity search is temporarily unavailable. First name and customer number still work.';
    }
    const condition = where.length ? where.join(' AND ') : '1=1';
    const pageRows = await select(`SELECT u.id, u.firstname, u.lastname, u.email FROM dtm_user u WHERE ${condition} ORDER BY u.firstname, u.id LIMIT :limit OFFSET :offset`, { ...replacements, limit: perPage + 1 });
    const { rows, total } = await finishSearchPage(pageRows, perPage, offset, async () => {
      const [count] = await select(`SELECT COUNT(*) AS total FROM dtm_user u WHERE ${condition}`, replacements);
      return Number(count.total);
    });
    /* After the access code a picker shows real surnames and emails too, until the window ends (owner, 4 Dec 2026),
       read as a list's are; someone still being read shows the masked copy for a moment. */
    const lookup = revealed ? await identity.forList(rows.map((r) => r.id)) : null;
    const option = (r) => {
      const shown = showsReal(revealed, lookup, r.id);
      const real = shown ? lookup.byId.get(Number(r.id)) : null;
      return { id: Number(r.id), label: [r.firstname, shown ? real?.lastname : r.lastname].filter(Boolean).join(' ') || `Customer #${r.id}`, detail: shown ? real?.email || '' : r.email || '' };
    };
    return { rows: rows.map(option), total, page, perPage, notice: [notice, listIdentityNotice(revealed, lookup)].filter(Boolean).join(' ') || null, ...listIdentity(revealed, lookup) };
  }
  if (!ids.length) where.push('s.is_deleted IS NULL');
  const from = 'FROM dtm_spaces s' + (search ? ' LEFT JOIN dtm_user u ON u.id = s.userid' : '');
  if (search) {
    /* Every word must be found in any of the eight space fields; a number is also the space's id or number. */
    const found = wordGroups(searchWords(search).map((text) => ({ text })), (w) => [
      ...SPACE_FIELDS.map((column) => `${column} LIKE ${w.like} COLLATE utf8mb4_unicode_ci`),
      ...(w.num ? [`s.id = ${w.num} OR s.space_id = ${w.num}`] : [])]);
    if (found.sql) { where.push(found.sql); Object.assign(replacements, found.replacements); }
  }
  const condition = where.length ? where.join(' AND ') : '1=1';
  const pageRows = await select(`SELECT s.id, s.space_id, s.name, s.suburb, s.state ${from} WHERE ${condition} ORDER BY s.name, s.id LIMIT :limit OFFSET :offset`, { ...replacements, limit: perPage + 1 });
  const { rows, total } = await finishSearchPage(pageRows, perPage, offset, async () => {
    const [count] = await select(`SELECT COUNT(*) AS total ${from} WHERE ${condition}`, replacements);
    return Number(count.total);
  });
  return { rows: rows.map((r) => ({ id: Number(r.id), label: r.name || `Space #${r.id}`, detail: [r.suburb, r.state, r.space_id ? `No. ${r.space_id}` : ''].filter(Boolean).join(' · ') })), total, page, perPage };
}
async function list(q, paging, revealed = false) {
  const today = siteNow().slice(0, 10);
  const where = ['d.rule_type = 1'];
  const replacements = { today };
  for (const [key, column] of [['liability', 'd.discount_liability'], ['kind', 'd.coupen_type']]) if (q[key]) { where.push(`${column} = :${key}`); replacements[key] = q[key]; }
  if (q.start_from) { where.push('d.start_date >= :start_from'); replacements.start_from = q.start_from; }
  if (q.start_to) { where.push('d.start_date <= :start_to'); replacements.start_to = q.start_to; }
  if (q.search) {
    const terms = q.search.trim().split(/\s+/).filter(Boolean).slice(0, 10);
    terms.forEach((term, i) => { where.push(`d.coupon LIKE :search${i} COLLATE utf8mb4_unicode_ci`); replacements[`search${i}`] = like(term); });
  }
  if (q.status === 'inactive') where.push("d.status = '0'");
  if (q.status === 'upcoming') where.push("d.status = '1' AND d.start_date > :today");
  if (q.status === 'expired') where.push("d.status = '1' AND d.end_date < :today");
  if (q.status === 'exhausted') where.push(`d.status = '1' AND d.start_date <= :today AND d.end_date >= :today AND d.no_of_coupen_use > 0 AND ${bookingCount} >= d.no_of_coupen_use`);
  if (q.status === 'active') where.push(`d.status = '1' AND d.start_date <= :today AND d.end_date >= :today AND (d.no_of_coupen_use IS NULL OR d.no_of_coupen_use = 0 OR ${bookingCount} < d.no_of_coupen_use)`);
  const condition = where.join(' AND ');
  const [[count]] = await sequelize.query(`SELECT COUNT(*) AS total FROM dtm_discount d WHERE ${condition}`, { replacements });
  const sort = sorts[paging.sort] || sorts.id;
  const order = paging.order === 'asc' ? 'ASC' : 'DESC';
  const rows = await select(`SELECT d.*, ${bookingCount} AS totalused FROM dtm_discount d WHERE ${condition} ORDER BY ${sort} ${order}, d.id ${order} LIMIT :limit OFFSET :offset`, { ...replacements, limit: paging.limit, offset: paging.offset });
  /* The codes are masked until the access code and in full after it, on the list too (owner, 4 Dec 2026). */
  return { rows: rows.map((r) => summary(r, today, revealed)), total: Number(count.total), page: paging.page, perPage: paging.perPage, identity_revealed: Boolean(revealed), identity_pending: 0 };
}
async function one(id, revealed = false) {
  const [r] = await select(`SELECT d.*, ${bookingCount} AS totalused FROM dtm_discount d WHERE d.id = :id AND d.rule_type = 1 LIMIT 1`, { id });
  if (!r) return fail(404, 'not_found', 'That coupon does not exist.');
  const [users, spaces] = await Promise.all([
    select('SELECT user_id AS id FROM dtm_discount_users WHERE coupen_id = :id ORDER BY user_id', { id }),
    select('SELECT space_id AS id FROM dtm_discount_space WHERE coupen_id = :id ORDER BY space_id', { id }),
  ]);
  return ok('Coupon', 'coupon', { ...summary(r, siteNow().slice(0, 10), revealed), users: users.map((x) => Number(x.id)), spaces: spaces.map((x) => Number(x.id)) });
}
async function validateScope(body) {
  for (const [kind, ids, table] of [['customer', body.users, 'dtm_user'], ['space', body.spaces, 'dtm_space']]) {
    if (!ids.length) continue;
    const column = kind === 'space' ? 'id' : 'id';
    const rows = await select(`SELECT ${column} AS id FROM ${table} WHERE ${column} IN (:ids)`, { ids });
    if (rows.length !== ids.length) return fail(400, 'invalid_scope', `One or more selected ${kind}s no longer exist.`);
  }
  return null;
}
async function save(id, body, actor) {
  const code = body.coupon.trim();
  return withNamedLock(`coupon-code:${code.toLowerCase()}`, 'This coupon is being changed. Try again in a moment.', async () => {
    const old = id ? (await select('SELECT * FROM dtm_discount WHERE id = :id AND rule_type = 1 LIMIT 1', { id }))[0] : null;
    if (id && !old) return fail(404, 'not_found', 'That coupon does not exist.');
    const [duplicate] = await select('SELECT id FROM dtm_discount WHERE coupon = :coupon AND id <> :id LIMIT 1', { coupon: code, id: id || 0 });
    if (duplicate) return fail(409, 'duplicate_coupon', 'That coupon code is already in use.');
    const [giftCode] = await select('SELECT id FROM dtm_gift_card WHERE coupen_code = :coupon LIMIT 1', { coupon: code });
    if (giftCode) return fail(409, 'duplicate_coupon', 'That code already belongs to a gift card.');
    const scopeIssue = await validateScope(body);
    if (scopeIssue) return scopeIssue;
    const values = { ...body, coupon: code, users: undefined, spaces: undefined, id: id || 0, created: siteNow().slice(0, 10), admin_id: actor.id };
    const result = await sequelize.transaction(async (transaction) => {
      let savedId = id;
      if (id) {
        await sequelize.query('UPDATE dtm_discount SET discount_liability=:discount_liability, coupon=:coupon, allUser=:allUser, allSpace=:allSpace, coupen_type=:coupen_type, discount=:discount, start_date=:start_date, end_date=:end_date, no_of_coupen_use=:no_of_coupen_use, no_of_coupen_use_user=:no_of_coupen_use_user, status=:status WHERE id=:id AND rule_type=1', { replacements: values, transaction });
        await sequelize.query('DELETE FROM dtm_discount_users WHERE coupen_id = :id', { replacements: { id }, transaction });
        await sequelize.query('DELETE FROM dtm_discount_space WHERE coupen_id = :id', { replacements: { id }, transaction });
      } else {
        savedId = insertIdOf(await sequelize.query('INSERT INTO dtm_discount (rule_type, discount_liability, coupon, allUser, allSpace, coupen_type, discount, start_date, end_date, no_of_coupen_use, no_of_coupen_use_user, created, status, created_by) VALUES (1, :discount_liability, :coupon, :allUser, :allSpace, :coupen_type, :discount, :start_date, :end_date, :no_of_coupen_use, :no_of_coupen_use_user, :created, :status, :admin_id)', { replacements: values, transaction }));
      }
      if (!savedId) throw new Error('No coupon ID was returned.');
      if (body.allUser === 0) for (const userId of body.users) await sequelize.query('INSERT INTO dtm_discount_users (coupen_id, user_id) VALUES (:id, :user_id)', { replacements: { id: savedId, user_id: userId }, transaction });
      if (body.allSpace === 0) for (const spaceId of body.spaces) await sequelize.query('INSERT INTO dtm_discount_space (coupen_id, space_id) VALUES (:id, :space_id)', { replacements: { id: savedId, space_id: spaceId }, transaction });
      return savedId;
    });
    await log.writeActivity({ user: actor.user, logType: id ? 'Coupon updated' : 'Coupon created', description: `Coupon ${result}`, oldData: old ? { id, discount: old.discount, status: old.status } : null, newData: { id: result, discount: body.discount, status: body.status } });
    return ok(id ? 'Coupon updated.' : 'Coupon created.', 'coupon_saved', { id: result });
  });
}
async function setStatus(id, active, actor) {
  return withNamedLock(`coupon:${id}`, 'This coupon is being changed. Try again in a moment.', async () => {
    const [old] = await select('SELECT id, coupon, status FROM dtm_discount WHERE id = :id AND rule_type = 1 LIMIT 1', { id });
    if (!old) return fail(404, 'not_found', 'That coupon does not exist.');
    await sequelize.query('UPDATE dtm_discount SET status = :status WHERE id = :id AND rule_type = 1', { replacements: { id, status: active ? '1' : '0' } });
    await log.writeActivity({ user: actor.user, logType: active ? 'Coupon enabled' : 'Coupon disabled', description: `Coupon ${id}`, oldData: { status: old.status }, newData: { status: active ? '1' : '0' } });
    return ok(active ? 'Coupon enabled.' : 'Coupon disabled.', 'coupon_status', { id, enabled: active });
  });
}
async function remove(id, actor) {
  return withNamedLock(`coupon:${id}`, 'This coupon is being changed. Try again in a moment.', async () => {
    const [old] = await select('SELECT id, coupon FROM dtm_discount WHERE id = :id AND rule_type = 1 LIMIT 1', { id });
    if (!old) return fail(404, 'not_found', 'That coupon does not exist.');
    const [used] = await select("SELECT id FROM dtm_booking WHERE discount_id = :id AND LOWER(TRIM(COALESCE(discount_type, ''))) IN ('coupon', 'coupen', 'book_again', '') LIMIT 1", { id });
    if (used) return fail(409, 'coupon_used', 'This coupon has booking history. Disable it instead of deleting it.');
    await sequelize.transaction(async (transaction) => {
      await sequelize.query('DELETE FROM dtm_discount_users WHERE coupen_id = :id', { replacements: { id }, transaction });
      await sequelize.query('DELETE FROM dtm_discount_space WHERE coupen_id = :id', { replacements: { id }, transaction });
      await sequelize.query('DELETE FROM dtm_discount WHERE id = :id AND rule_type = 1', { replacements: { id }, transaction });
    });
    await log.writeActivity({ user: actor.user, logType: 'Coupon deleted', description: `Coupon ${id}`, oldData: { id } });
    return ok('Coupon deleted.', 'coupon_deleted', { id });
  });
}
module.exports = { list, one, save, setStatus, remove, options, sorts, summary };
