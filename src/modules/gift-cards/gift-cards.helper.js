const { paginationView } = require('../../helpers/pagination.helper');
const crypto = require('node:crypto');
const { Op } = require('sequelize');
const { GiftCard, GiftHistory, ActivityLog, tx } = require('../../models');
const { sequelize } = require('../../bootstrap/database');
const { withNamedLock } = require('../../helpers/lock.helper');
const { siteNow } = require('../../helpers/clock.helper');

const ok = (message, type, data) => ({ status: '1', code: 200, message, type, data });
const fail = (code, type, message) => ({ status: '0', code, message, type });
const cents = (value) => Math.round(Number(value || 0) * 100);
const remainingCents = (card) => Math.max(0, cents(card.price) - cents(card.used_balance));
const expiryDay = (createdDay) => { const date = new Date(`${createdDay}T00:00:00Z`); date.setUTCFullYear(date.getUTCFullYear() + 3); return date.toISOString().slice(0, 10); };
const canDelete = (card, counts) => Boolean(card && String(card.transaction_id || '').startsWith('ADMIN:') && !card.sent_at && cents(card.used_balance) === 0 && counts.history === 0 && counts.bookings === 0 && counts.adminIssued);
const plain = (row) => row && (typeof row.get === 'function' ? row.get({ plain: true }) : row);
const maskCode = (value) => value ? `•••• ${String(value).slice(-4)}` : '';
const maskText = (value) => value ? '••••' : '';
const shape = (value, revealed = false) => {
  const r = plain(value);
  return {
    id: Number(r.id), coupen_code: revealed ? r.coupen_code : maskCode(r.coupen_code),
    price_cents: cents(r.price), used_cents: cents(r.used_balance), remaining_cents: remainingCents(r),
    from_first_name: r.from_first_name || '', from_last_name: revealed ? r.from_last_name : maskText(r.from_last_name),
    from_email: revealed ? r.from_email : maskText(r.from_email), from_number: revealed ? r.from_number : maskText(r.from_number),
    to_first_name: r.to_first_name || '', to_last_name: revealed ? r.to_last_name : maskText(r.to_last_name),
    to_email: revealed ? r.to_email : maskText(r.to_email),
    occasion: revealed ? r.occasion : maskText(r.occasion), message: revealed ? r.message : maskText(r.message),
    transaction_id: revealed ? r.transaction_id : maskText(r.transaction_id), payment_type: r.payment_type,
    created: r.created, expire_date: r.expire_date, scheduled_date: r.scheduled_date, sent_at: r.sent_at,
    can_delete: String(r.transaction_id || '').startsWith('ADMIN:') && !r.sent_at && cents(r.used_balance) === 0,
    identity: revealed ? 'revealed' : 'masked',
  };
};
const escapeLike = (s) => s.replace(/[\\%_]/g, '\\$&');
const sortable = {
  id: 'id', coupen_code: 'coupen_code', to_first_name: 'to_first_name', from_first_name: 'from_first_name',
  created: 'created', expire_date: 'expire_date',
  price_cents: sequelize.literal('CAST(price AS DECIMAL(12,2))'),
  remaining_cents: sequelize.literal('(CAST(price AS DECIMAL(12,2)) - COALESCE(used_balance, 0))'),
  status: sequelize.literal(`CASE WHEN expire_date < $today THEN 1 WHEN scheduled_date > $today THEN 2
    WHEN CAST(price AS DECIMAL(12,2)) <= COALESCE(used_balance, 0) THEN 3
    WHEN COALESCE(used_balance, 0) > 0 THEN 4 ELSE 5 END`),
};
const SORTABLE = Object.keys(sortable);
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const generateCode = () => {
  const group = () => Array.from({ length: 4 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
  return `SNIFF-${group()}-${group()}-${group()}`;
};
const checkEditDates = (card, body, today) => {
  if (card.sent_at && Object.keys(body).some((key) => key !== 'expire_date')) return 'A sent gift card’s delivery and personal details cannot be changed.';
  const currentExpiry = String(card.expire_date).slice(0, 10);
  const nextExpiry = body.expire_date || currentExpiry;
  const earliestExpiry = [currentExpiry, expiryDay(String(card.created).slice(0, 10))].sort().at(-1);
  if (body.expire_date && (nextExpiry < earliestExpiry || nextExpiry <= today)) return 'Expiry can only be extended beyond the current and original three-year dates.';
  const delivery = body.scheduled_date === undefined ? card.scheduled_date : body.scheduled_date;
  if (body.scheduled_date && body.scheduled_date < today) return 'Choose today or a later delivery date.';
  if (delivery && String(delivery).slice(0, 10) > nextExpiry) return 'Choose a delivery date before the gift card expires.';
  return null;
};

async function list(q, paging, revealed = false) {
  const where = {};
  const and = [];
  if (q.search) {
    const fields = ['coupen_code', 'from_first_name', 'from_last_name', 'from_email', 'from_number', 'to_first_name', 'to_last_name', 'to_email', 'transaction_id'];
    const terms = q.search.trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 10);
    const clauses = terms.map((term) => ({ [Op.or]: fields.map((field) => sequelize.where(sequelize.fn('LOWER', sequelize.col(field)), { [Op.like]: `%${escapeLike(term)}%` })) }));
    if (clauses.length === 1) where[Op.or] = clauses[0][Op.or];
    else if (clauses.length > 1) and.push(...clauses);
  }
  if (q.created_from || q.created_to) where.created = { ...(q.created_from ? { [Op.gte]: q.created_from } : {}), ...(q.created_to ? { [Op.lte]: q.created_to } : {}) };
  const today = siteNow().slice(0, 10);
  if (q.status === 'expired') where.expire_date = { [Op.lt]: today };
  if (q.status === 'scheduled') { where.expire_date = { [Op.gte]: today }; where.scheduled_date = { [Op.gt]: today }; }
  if (['available', 'partly_used', 'used'].includes(q.status)) {
    and.push({ expire_date: { [Op.gte]: today } });
    and.push({ [Op.or]: [{ scheduled_date: null }, { scheduled_date: { [Op.lte]: today } }] });
    if (q.status === 'available') and.push({ used_balance: { [Op.lte]: 0 } });
    if (q.status === 'partly_used') {
      and.push({ used_balance: { [Op.gt]: 0 } });
      and.push(sequelize.where(sequelize.literal('(CAST(price AS DECIMAL(12,2)) - COALESCE(used_balance, 0))'), Op.gt, 0));
    }
    if (q.status === 'used') and.push(sequelize.where(sequelize.literal('(CAST(price AS DECIMAL(12,2)) - COALESCE(used_balance, 0))'), Op.lte, 0));
  }
  if (and.length) where[Op.and] = and;
  const sort = sortable[paging.sort] || sortable.id;
  const order = [[sort, paging.order.toUpperCase()], ...(paging.sort === 'id' ? [] : [['id', paging.order.toUpperCase()]])];
  const result = await GiftCard.findAndCountAll({ where, limit: paging.limit, offset: paging.offset, order, bind: { today } });
  /* After the access code the list shows the codes, names and emails in full too (owner, 4 Dec 2026): they are on the
     card's own row, so nothing is read from the sign-in service and nothing is pending. */
  return { rows: result.rows.map((row) => shape(row, revealed)), total: result.count, page: paging.page, perPage: paging.perPage, identity_revealed: Boolean(revealed), identity_pending: 0 };
}

async function one(id, historyPaging = { page: 1, perPage: 25 }, revealed = false) {
  const card = await GiftCard.findByPk(id);
  if (!card) return fail(404, 'gift_card_missing', 'That gift card could not be found.');
  const page = historyPaging.page || 1;
  const perPage = historyPaging.perPage || 25;
  const history = await GiftHistory.findAndCountAll({ where: { gift_id: id }, order: [['id', 'DESC']], limit: perPage, offset: (page - 1) * perPage });
  const historyUsedCents = cents(await GiftHistory.sum('used_amount', { where: { gift_id: id } }));
  const [[bookings]] = await sequelize.query("SELECT COUNT(*) AS n FROM dtm_booking WHERE discount_id = :id AND LOWER(discount_type) IN ('gift', 'giftcard')", { replacements: { id } });
  const numericIds = [...new Set(history.rows.map((row) => String(plain(row).description || '').trim()).filter((s) => /^\d+$/.test(s)).map(Number))];
  const [linked] = numericIds.length ? await sequelize.query("SELECT id, booking_id FROM dtm_booking WHERE id IN (:ids) AND discount_id = :id AND LOWER(discount_type) IN ('gift', 'giftcard')", { replacements: { ids: numericIds, id } }) : [[]];
  const bookingCodeById = new Map(linked.map((row) => [Number(row.id), String(row.booking_id || '')]));
  const data = shape(card, revealed);
  data.history = history.rows.map((row) => {
    const h = plain(row);
    const raw = String(h.description || '').trim();
    const numeric = /^\d+$/.test(raw) ? Number(raw) : null;
    const bookingCode = numeric === null ? null : bookingCodeById.get(numeric);
    const signed = cents(h.used_amount);
    return {
      id: Number(h.id), created: h.created, kind: signed < 0 ? 'restore' : 'use',
      change_cents: -signed, booking_id: bookingCode === undefined ? null : numeric,
      booking_code: bookingCode ?? null, link_status: numeric === null ? 'unlinked' : bookingCode === undefined ? 'missing' : 'linked',
    };
  });
  data.history_total = history.count;
  data.history_page = page;
  data.history_per_page = perPage;
  data.history_pagination = paginationView({ page, per_page: perPage, total: history.count, rowCount: data.history.length });
  data.history_mismatch_cents = cents(plain(card).used_balance) - historyUsedCents;
  data.booking_count = Number(bookings.n || 0);
  data.can_delete = canDelete(plain(card), { history: history.count, bookings: data.booking_count, adminIssued: true });
  return ok('Gift card details', 'gift_card', data);
}

async function activity(transaction, actor, action, id, detail) {
  const name = [actor.user?.firstname, actor.user?.lastname].filter(Boolean).join(' ') || `Admin ${actor.id}`;
  await ActivityLog.create({ user_id: actor.id, user_name: name, user_type: 'Admin', user: name.slice(0, 50), log_type: action,
    description: `Gift card #${id}: ${detail}`, json_format: '0', created_date: siteNow() }, { transaction });
}

async function create(body, actor) {
  const reference = `ADMIN:${body.payment_reference}`;
  return withNamedLock(`giftcard-capture:${reference}`, 'This payment reference is being used right now. Try again.', async () => {
    if (await GiftCard.findOne({ where: { transaction_id: reference } })) return fail(409, 'duplicate_payment', 'A gift card already uses that payment reference.');
    const today = siteNow().slice(0, 10);
    if (body.scheduled_date && body.scheduled_date < today) return fail(400, 'delivery_date', 'Choose today or a later delivery date.');
    if (body.scheduled_date && body.scheduled_date > expiryDay(today)) return fail(400, 'delivery_date', 'Choose a delivery date before the gift card expires.');
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = generateCode();
      if (await GiftCard.findOne({ where: { coupen_code: code } })) continue;
      return tx.run(async (transaction) => {
        const row = await GiftCard.create({ ...body, price: Number(body.price).toFixed(2), used_balance: 0, coupen_code: code,
          payment_type: 0, transaction_id: reference, created: today, expire_date: expiryDay(today), from_user_id: 0, to_user_id: 0, sent_at: null,
          scheduled_date: body.scheduled_date || null }, { transaction });
        await activity(transaction, actor, 'Admin gift card issued', row.id, `issued for $${Number(body.price).toFixed(2)} against an external payment reference`);
        return ok('Gift card created. No message was sent.', 'gift_card_created', shape(row));
      });
    }
    return fail(409, 'code_collision', 'Could not make a unique gift card code. Please try again.');
  });
}

async function edit(id, body, actor) {
  return withNamedLock(`giftcard:${id}`, 'This gift card is being updated right now. Try again.', async () => tx.run(async (transaction) => {
    const row = await GiftCard.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!row) return fail(404, 'gift_card_missing', 'That gift card could not be found.');
    const dateError = checkEditDates(row, body, siteNow().slice(0, 10));
    if (dateError) return fail(409, 'gift_card_edit_refused', dateError);
    await row.update(body, { transaction });
    await activity(transaction, actor, 'Admin gift card edited', id, 'permitted details or expiry updated');
    return ok('Gift card details saved.', 'gift_card_updated', shape(row));
  }));
}

async function remove(id, body, actor) {
  return withNamedLock(`giftcard:${id}`, 'This gift card is being updated right now. Try again.', async () => tx.run(async (transaction) => {
    const row = await GiftCard.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!row) return fail(404, 'gift_card_missing', 'That gift card could not be found.');
    const history = await GiftHistory.count({ where: { gift_id: id }, transaction });
    const [[booking]] = await sequelize.query("SELECT COUNT(*) AS n FROM dtm_booking WHERE discount_id = :id AND LOWER(discount_type) IN ('gift', 'giftcard')", { replacements: { id }, transaction });
    if (!canDelete(row, { history, bookings: Number(booking.n || 0), adminIssued: true })) return fail(409, 'gift_card_in_use', 'Only an unsent, unused admin-issued gift card with no bookings can be deleted.');
    await activity(transaction, actor, 'Admin gift card deleted', id, `deleted after external void or refund ${body.refund_reference}. Reason: ${body.reason}.`);
    await row.destroy({ transaction });
    return ok('Gift card deleted.', 'gift_card_deleted', { id });
  }));
}

module.exports = { rules: { remainingCents, canDelete, expiryDay, maskCode, generateCode, checkEditDates }, SORTABLE, list, one, create, edit, remove };
