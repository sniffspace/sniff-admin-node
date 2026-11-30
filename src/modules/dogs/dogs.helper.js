const { identity } = require('../../services/identity.service');
const { siteNow } = require('../../helpers/clock.helper');
const { queries } = require('./dogs.queries');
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
const shapeDog = (r, lookup, revealed) => ({
  id: Number(r.id), dogid: Number(r.dogid || 0), owner: shapeOwner(r, lookup, revealed),
  name: r.name || '', breed: r.breed || '', gender: genderOf(r.gender), size: r.size == null ? null : Number(r.size),
  size_label: OPTIONS.size.find((option) => Number(option.value) === Number(r.size))?.label || null,
  description: r.description || '', birthdate: r.birthdate || null, weight: r.weight == null ? null : Number(r.weight),
  vaccinationdate: r.vaccinationdate || null, desexed: Number(r.desexed) === 1,
  socialisation: r.socialisation, energylevel: r.energylevel, training_level: r.training_level,
  behaviourtraits: listOf(r.behaviourtraits), favouriteactivities: listOf(r.favouriteactivities),
  photo_url: photoOf(r.dog_image_url), draft: Number(r.draft) === 1, dogwaiver: Number(r.dogwaiver) === 1,
  dogwaivertime: r.dogwaivertime || null, created: r.createddate || null, updated: r.updated_date || null,
  active: Number(r.isactive) === 1, suspended: String(r.suspend) === '1', suspension_unknown: !['0', '1'].includes(String(r.suspend)),
  vaccination_expired: Boolean(dateKey(r.vaccinationdate) && dateKey(r.vaccinationdate) < siteNow().slice(0, 10)),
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
const list = async (q, paging, revealed) => {
  const { filters: f, notice: searchNotice } = await searchFiltersFor(q, revealed);
  const [rows, total] = await Promise.all([queries.list(f, paging), queries.count(f)]);
  const lookup = await lookupFor(rows, revealed);
  return { rows: rows.map((r) => shapeDog(r, lookup, revealed)), total, page: paging.page, per_page: paging.perPage,
    total_pages: Math.max(1, Math.ceil(total / paging.perPage)), identity_revealed: revealed,
    notice: revealed && rows.length && !lookup?.ok ? 'Real owner contact details could not be loaded right now.' : searchNotice };
};
const one = async (id, revealed) => {
  const row = await queries.one(id);
  if (!row) return fail(404, 'dog_not_found', 'That dog does not exist.');
  const lookup = await lookupFor([row], revealed);
  return ok('Dog', 'dog', { dog: shapeDog(row, lookup, revealed), identity_revealed: revealed,
    notice: revealed && !lookup?.ok ? 'Real owner contact details could not be loaded right now.' : null });
};
module.exports = { photoOf, list, one, shapeOwner, shapeDog, filtersFor, searchFiltersFor, ok, fail };
