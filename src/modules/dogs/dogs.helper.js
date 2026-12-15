const { identity } = require('../../services/identity.service');
const { showsReal, isPending, listIdentity, listIdentityNotice } = require('../../helpers/list-identity.helper');
const { siteNow } = require('../../helpers/clock.helper');
const { queries } = require('./dogs.queries');
const { finishSearchPage } = require('../../helpers/search.helper');
const { OPTIONS } = require('./dogs.options');

const ok = (message, type, data) => ({ status: '1', code: 200, message, type, data });
const fail = (code, type, message) => ({ status: '0', code, message, type, data: null });
const parsed = (value) => { if (typeof value !== 'string') return value; try { return JSON.parse(value); } catch { return value; } };
const listOf = (value) => { const result = parsed(value); return Array.isArray(result) ? result.filter((v) => typeof v === 'string') : []; };
const photoOf = (value) => {
  const data = parsed(value);
  const pick = (item) => typeof item === 'string' && /^https?:\/\//i.test(item) ? item : null;
  if (typeof data === 'string') return pick(data);
  return data && typeof data === 'object' ? pick(data.image_main_url) || pick(data.main_img) || pick(data.image_thumb_medium) || pick(data.thumb_img) : null;
};
const dateKey = (value) => value instanceof Date ? value.toISOString().slice(0, 10) : value == null ? '' : String(value).slice(0, 10);
/* BUG-2827 - 'Male' and 'male' are the same answer; anything else is shown as stored. */
const genderOf = (value) => { const v = String(value ?? '').trim().toLowerCase(); return v === 'male' || v === 'female' ? v : (String(value ?? '').trim() || null); };
const shapeOwner = (r, lookup, revealed) => {
  /* BUG-2827 - four live dogs point at a customer row that no longer exists: say so, never a link to #0. */
  if (r.owner_row_id === null) return { id: Number(r.userid || 0), firstname: '', lastname: '', email: '', mobile: '', identity: 'masked', missing: true };
  const real = revealed && lookup?.ok ? lookup.byId.get(Number(r.userid)) : null;
  const state = !revealed ? 'masked' : !lookup?.ok ? 'unavailable' : !real ? 'missing' : real.unreadable ? 'unreadable' : 'ok';
  return {
    id: Number(r.userid), firstname: r.firstname || '',
    lastname: revealed ? (real?.lastname ?? null) : (r.masked_lastname || ''),
    email: revealed ? (real?.email ?? null) : (r.masked_email || ''),
    mobile: revealed ? (real?.mobile ?? null) : (r.masked_mobile || ''), identity: state,
  };
};
/**
 * Reads a yes/no worked out in SQL (1, 0 or NULL); a row without it (a stubbed test row) falls back to
 * the same test on the raw column.
 *
 * @param {unknown} sqlValue - The flag as SQL returned it, or undefined when the query did not select it.
 * @param {boolean} fallback - The same test made on the raw column.
 * @returns {boolean} Whether the flag is set.
 */
const flagOf = (sqlValue, fallback) => (sqlValue === undefined ? fallback : Number(sqlValue) === 1);
/**
 * The dog's status key, in the order of the SQL status (dogs.queries STATE_SQL), from the dog's flags.
 *
 * @param {{ draft: boolean, active: boolean, suspension_unknown: boolean, suspended: boolean, vaccination_expired: boolean }} d - The shaped flags.
 * @returns {string} One of draft, inactive, review, suspended, vaccination, active.
 */
const stateOf = (d) => (d.draft && !d.active ? 'draft' : !d.active ? 'inactive' : d.suspension_unknown ? 'review' : d.suspended ? 'suspended' : d.vaccination_expired ? 'vaccination' : 'active');
const shapeDog = (r, lookup, revealed) => {
  const flags = {
    draft: Number(r.draft) === 1,
    active: Number(r.isactive) === 1,
    suspended: flagOf(r.is_suspended, String(r.suspend) === '1'),
    suspension_unknown: flagOf(r.is_suspension_unknown, !['0', '1'].includes(String(r.suspend))),
    vaccination_expired: flagOf(r.is_vaccination_expired, Boolean(dateKey(r.vaccinationdate) && dateKey(r.vaccinationdate) < siteNow().slice(0, 10))),
  };
  // The status shown on the badge is the one SQL worked out, the same that the Status filter and sort use.
  return { ...shapeDogFields(r, lookup, revealed), ...flags, state: r.state_key || stateOf(flags) };
};
const shapeDogFields = (r, lookup, revealed) => ({
  id: Number(r.id), dogid: Number(r.dogid || 0), owner: shapeOwner(r, lookup, revealed),
  name: r.name || '', breed: r.breed || '', gender: genderOf(r.gender), size: r.size == null ? null : Number(r.size),
  size_label: OPTIONS.size.find((option) => Number(option.value) === Number(r.size))?.label || null,
  description: r.description || '', birthdate: r.birthdate || null, weight: r.weight == null ? null : Number(r.weight),
  vaccinationdate: r.vaccinationdate || null, desexed: Number(r.desexed) === 1,
  socialisation: r.socialisation, energylevel: r.energylevel, training_level: r.training_level,
  behaviourtraits: listOf(r.behaviourtraits), favouriteactivities: listOf(r.favouriteactivities),
  photo_url: photoOf(r.dog_image_url), draft: Number(r.draft) === 1, dogwaiver: Number(r.dogwaiver) === 1,
  dogwaivertime: r.dogwaivertime || null, created: r.createddate || null, updated: r.updated_date || null,
  avg_rating: Number(r.avg_rating || 0), total_review: Number(r.total_review || 0),
});
const lookupFor = (rows, revealed) => { const ids = [...new Set(rows.filter((r) => r.owner_row_id !== null).map((r) => Number(r.userid)))]; return revealed && ids.length ? identity.lookup(ids) : null; };
const nextDay = (s) => { const d = new Date(`${s}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
const filtersFor = (q) => ({ ...q, search: q.search?.trim(), today: siteNow().slice(0, 10), created_to_exclusive: q.created_to ? nextDay(q.created_to) : undefined });
const searchFiltersFor = async (q, revealed) => {
  const filters = filtersFor(q);
  let notice = null;
  if (filters.search && /^[-a-z0-9]{1,10}$/i.test(filters.search) && /\d/.test(filters.search)) {
    filters.booking_dog_ids = await queries.bookingDogIds(filters.search);
  }
  /* BUG-2829 - the words of a two-word search, for the "every word somewhere" match. */
  const typedWords = filters.search && !/^[\d\s()+-]+$/.test(filters.search) ? filters.search.split(/\s+/).filter((word) => word.length >= 2).slice(0, 5) : [];
  if (typedWords.length >= 2) filters.search_words = typedWords;
  /* CHANGE-2831 (owner 2026-10-26: "bina uske bhi proper chalna chahiye") - searching by a real email, mobile or
     surname works WITHOUT the access code; only what is SHOWN stays masked until the code (CHANGE-2820). */
  if (filters.search?.length >= 2) {
    const found = await identity.search(filters.search, { names: true });
    if (found.ok) {
      filters.owner_identity_ids = found.ids;
      const words = filters.search.split(/\s+/).filter((word) => word.length >= 2);
      if (words.length >= 2 && !/^[\d\s()+-]+$/.test(filters.search)) {
        filters.owner_words = [];
        for (const word of words.slice(0, 5)) {
          const part = await identity.search(word, { names: true });
          filters.owner_words.push({ word, ids: part.ok ? part.ids : [] });
        }
      }
    } else notice = 'Search by the owner’s surname, email or mobile is unavailable right now. Dog details, booking number, owner first name and owner ID can still be searched.';
  }
  return { filters, notice };
};
/**
 * One page of dogs. After the access code the owners show real details too, until the window ends (owner,
 * 4 Dec 2026), read as a list's are (identity.forList): an owner still being read - or every owner, when the
 * sign-in service cannot be read - keeps the masked copies for that moment.
 *
 * @param {object} q - The validated query.
 * @param {object} paging - parseListQuery's paging.
 * @param {boolean} revealed - The session has entered its access code.
 * @returns {Promise<object>} The rows, paging, identity_revealed / identity_pending and any notice.
 */
const list = async (q, paging, revealed) => {
  const { filters: f, notice: searchNotice } = await searchFiltersFor(q, revealed);
  const filtered = Object.keys(q).some(key => !['page', 'per_page', 'sort', 'order'].includes(key) && q[key] != null && q[key] !== '');
  // A short filtered page proves its exact total. Keep the parallel reads for the unfiltered list.
  const { rows, total } = filtered
    ? await finishSearchPage(
      await queries.list(f, { ...paging, limit: paging.limit + 1 }),
      paging.limit, paging.offset, () => queries.count(f),
    )
    : await Promise.all([queries.list(f, paging), queries.count(f)]).then(([rows, total]) => ({ rows, total }));
  const owners = [...new Set(rows.filter((r) => r.owner_row_id !== null).map((r) => Number(r.userid)))];
  const lookup = revealed && owners.length ? await identity.forList(owners) : null;
  const row = (r) => {
    const dog = shapeDog(r, lookup, showsReal(revealed, lookup, r.userid));
    return isPending(revealed, lookup, r.userid) && !dog.owner.missing ? { ...dog, owner: { ...dog.owner, identity: 'pending' } } : dog;
  };
  return { rows: rows.map(row), total, page: paging.page, per_page: paging.perPage,
    total_pages: Math.max(1, Math.ceil(total / paging.perPage)), ...listIdentity(revealed, lookup),
    notice: [searchNotice, rows.length ? listIdentityNotice(revealed, lookup) : null].filter(Boolean).join(' ') || null };
};
const one = async (id, revealed) => {
  const row = await queries.one(id, siteNow().slice(0, 10));
  if (!row) return fail(404, 'dog_not_found', 'That dog does not exist.');
  const lookup = await lookupFor([row], revealed);
  return ok('Dog', 'dog', { dog: shapeDog(row, lookup, revealed), identity_revealed: revealed,
    notice: revealed && !lookup?.ok ? 'Real owner contact details could not be loaded right now.' : null });
};
module.exports = { photoOf, list, one, shapeOwner, shapeDog, stateOf, filtersFor, searchFiltersFor, ok, fail };
