const { sequelize } = require('../../bootstrap/database');
const { identity } = require('../../services/identity.service');
const { showsReal, isPending, listIdentity, listIdentityNotice } = require('../../helpers/list-identity.helper');
const { withNamedLock } = require('../../helpers/lock.helper');
const { dayStartUtc, SITE_ZONE } = require('../../helpers/clock.helper');
const { spaceTime } = require('../../helpers/space-time.helper');
const { getLocalDateTimeCandidates } = require('../spaces/calendar/app/services/spaceTimezone.service');
const { CLOCK_COLUMNS, CLOCK_JOINS } = require('../bookings/bookings.queries');
const log = require('../../helpers/log.helper');

const ok = (message, type, data) => ({ status: '1', code: 200, message, type, data });
const fail = (code, type, message) => ({ status: '0', code, type, message });
const select = async (sql, replacements = {}, transaction) => (await sequelize.query(sql, { replacements, ...(transaction ? { transaction } : {}) }))[0];
const { searchWords, wordsWithPeople, wordGroups } = require('../../helpers/search.helper');
const like = (value) => `%${String(value).replace(/[\\%_]/g, '\\$&')}%`;
const sortColumns = Object.freeze({ id: 'c.id', last_activity: 'last_message_id', started_at: 'c.started_at', guest_name: 'guest.firstname', host_name: 'host.firstname', message_count: 'message_count', space_name: 'space.name' });
// An administrator sees the pair as active while either participant still has an active linked thread.
const bothArchived = (prefix = '') => `CASE WHEN COALESCE(${prefix}archive_dog_owner, 0) = 0 AND COALESCE(${prefix}archive_space_owner, 0) = 0
  THEN CASE WHEN COALESCE(${prefix}archive, 0) <> 0 THEN 1 ELSE 0 END WHEN ${prefix}archive_dog_owner = 1 AND ${prefix}archive_space_owner = 1 THEN 1 ELSE 0 END`;
const pairFrom = `(SELECT MIN(id) AS id, dog_owner_id AS guest_id, space_owner_id AS host_id,
  MAX(last_chat_date) AS last_activity, MIN(on_date) AS started_at,
  MAX(status) AS status, MIN(${bothArchived()}) AS archived, COUNT(*) AS thread_count,
  CASE WHEN COUNT(NULLIF(space_id, 0)) = COUNT(*) AND MIN(space_id) = MAX(space_id) THEN MAX(space_id) END AS common_space_id
  FROM dtm_chat_master GROUP BY dog_owner_id, space_owner_id) c
  LEFT JOIN dtm_user guest ON guest.id = c.guest_id
  LEFT JOIN dtm_user host ON host.id = c.host_id`;
const messageCount = `(SELECT COUNT(*) FROM dtm_chat_records r JOIN dtm_chat_master m ON m.id = r.chat_id
  WHERE m.dog_owner_id <=> c.guest_id AND m.space_owner_id <=> c.host_id)`;
const latestMessage = `(SELECT r.chat_text FROM dtm_chat_records r JOIN dtm_chat_master m ON m.id = r.chat_id
  WHERE m.dog_owner_id <=> c.guest_id AND m.space_owner_id <=> c.host_id ORDER BY r.id DESC LIMIT 1)`;
const latestMessageId = `(SELECT MAX(r.id) FROM dtm_chat_records r JOIN dtm_chat_master m ON m.id = r.chat_id
  WHERE m.dog_owner_id <=> c.guest_id AND m.space_owner_id <=> c.host_id)`;
const latestBookingRef = `(SELECT x.booking_id FROM dtm_chat_master x WHERE x.dog_owner_id <=> c.guest_id
  AND x.space_owner_id <=> c.host_id AND x.booking_id > 0 ORDER BY x.id DESC LIMIT 1)`;
const latestSpaceId = `(SELECT x.space_id FROM dtm_chat_master x WHERE x.dog_owner_id <=> c.guest_id
  AND x.space_owner_id <=> c.host_id AND x.space_id > 0 ORDER BY x.id DESC LIMIT 1)`;
const stamp = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** Reads a database timestamp on the connection's UTC clock, independent of the server's timezone. */
function databaseInstant(value) {
  if (value instanceof Date) return value;
  const stamp = String(value ?? '').trim().replace(' ', 'T');
  return new Date(/[zZ]$|[+-]\d\d:?\d\d$/.test(stamp) ? stamp : stamp + 'Z');
}

/**
 * Recovers an app-written Sydney message stamp using its recorded Unix time.
 *
 * @param {Date|string} value - The stored message time, UTC on legacy records.
 * @param {number|string|null} unixTime - The message writer's seconds or milliseconds since epoch.
 * @returns {Date|string} The confirmed instant or the original legacy timestamp.
 */
function messageInstant(value, unixTime) {
  const digits = String(unixTime ?? '');
  if (!/^(?:\d{10}|\d{13})$/.test(digits)) return value;
  const epoch = Number(unixTime) * (digits.length === 10 ? 1000 : 1);
  const raw = databaseInstant(value).getTime();
  if (!Number.isFinite(raw) || Math.abs(epoch - raw) <= 1000) return value;
  return getLocalDateTimeCandidates(SITE_ZONE, raw).some(c => Math.abs(c.utcMs - epoch) <= 1000) ? new Date(epoch) : value;
}

/**
 * Finds the space each conversation event belonged to. A guest and host can book several spaces.
 *
 * @param {Array<object>} events - One page of timestamps, participant IDs and optional thread space.
 * @returns {Promise<Array<string|null>>} Local times in input order, including null for an ambiguous space.
 */
async function eventSpaceTimes(events) {
  const lookups = [];
  const params = {};
  const candidates = events.map(() => new Map());
  for (const [i, event] of events.entries()) {
    if (!event.at || !event.guest || !event.host) continue;
    const raw = databaseInstant(event.at);
    if (!Number.isFinite(raw.getTime())) continue;
    const instants = event.source === 'sydney' ? getLocalDateTimeCandidates(SITE_ZONE, raw.getTime()).map(c => c.utcMs) : [raw.getTime()];
    for (const instant of instants) {
      const n = lookups.length;
      lookups.push(`SELECT :i${n} AS idx, :g${n} AS guest, :h${n} AS host, :t${n} AS instant`);
      params['i' + n] = i;
      params['g' + n] = event.guest;
      params['h' + n] = event.host;
      params['t' + n] = new Date(instant).toISOString().slice(0, 23).replace('T', ' ');
    }
  }
  if (lookups.length) {
    // Match the newest booking already created when the message was sent, as the customer chat does.
    const rows = await select(`SELECT e.idx, b.id AS booking_row, b.space_id, ${CLOCK_COLUMNS}
      FROM (${lookups.join(' UNION ALL ')}) e LEFT JOIN dtm_booking b
        ON b.user_id = e.guest AND b.space_owner_id = e.host AND b.booking_created_dt =
          (SELECT MAX(prior.booking_created_dt) FROM dtm_booking prior WHERE prior.user_id = e.guest
             AND prior.space_owner_id = e.host AND prior.booking_created_dt <= e.instant)
      ${CLOCK_JOINS}`, params);
    for (const row of rows) {
      const event = events[row.idx];
      if (!event) continue;
      const context = row.booking_row ? row : event.space;
      candidates[row.idx].set(context?.space_id || (row.booking_row ? 'booking-' + row.booking_row : null), context);
    }
  }
  return events.map((event, i) => {
    const matches = candidates[i];
    if (matches.size > 1) return null;
    return spaceTime(event.at, matches.size ? matches.values().next().value : event.space, event.source);
  });
}

function parsePayload(value) {
  let parsed = value;
  try { parsed = JSON.parse(String(value || '')); } catch { /* Legacy plain text. */ }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { text: String(parsed || ''), image: '', edited_at: null, deleted_at: null };
  return { text: String(parsed.txt || parsed.message || parsed.text || ''), image: String(parsed.img || ''), edited_at: stamp(parsed.edited_at), deleted_at: stamp(parsed.deleted_at) };
}

const person = (id, first, maskedLast, lookup, revealed) => {
  /* A list's read (identity.forList, owner 4 Dec 2026): someone still being read - or everyone, when the sign-in
     service cannot be read - keeps the masked surname, marked "pending" while it is read. */
  if (revealed && lookup?.list && !showsReal(revealed, lookup, id)) {
    return { id: Number(id) || null, name: [first, maskedLast].filter(Boolean).join(' ') || `Customer ${id}`, identity: isPending(revealed, lookup, id) ? 'pending' : 'masked' };
  }
  const real = revealed && lookup?.ok ? lookup.byId.get(Number(id)) : null;
  return { id: Number(id) || null, name: [first, revealed ? real?.lastname : maskedLast].filter(Boolean).join(' ') || `Customer ${id}`,
    identity: revealed ? (lookup?.ok ? (real ? 'revealed' : 'missing') : 'unavailable') : 'masked' };
};
const personLookup = (rows, revealed) => revealed ? identity.lookup(rows.flatMap((r) => [r.guest_id, r.host_id]).filter(Boolean), { exact: true }) : null;
/** The conversation list's people after the access code, read as a list's are; tagged so person() knows it is a list. */
const listLookup = async (rows, revealed) => (revealed ? { ...(await identity.forList(rows.flatMap((r) => [r.guest_id, r.host_id]).filter(Boolean))), list: true } : null);
const shapeConversation = (row, lookup, revealed, bookings) => ({
  id: Number(row.id), guest_name: person(row.guest_id, row.guest_firstname, row.guest_lastname, lookup, revealed).name,
  host_name: person(row.host_id, row.host_firstname, row.host_lastname, lookup, revealed).name,
  guest: person(row.guest_id, row.guest_firstname, row.guest_lastname, lookup, revealed),
  host: person(row.host_id, row.host_firstname, row.host_lastname, lookup, revealed),
  last_activity: row.last_activity || null, started_at: row.started_at || null,
  status: String(row.status ?? '0'), archived: Number(row.archived) === 1,
  thread_count: Number(row.thread_count || 0), message_count: Number(row.message_count || 0),
  booking_number: bookings.get(bookingKey(row.booking_ref, row.guest_id, row.host_id))?.number || '',
  booking_row_id: bookings.get(bookingKey(row.booking_ref, row.guest_id, row.host_id))?.row_id || null,
  space_name: row.space_name || bookings.get(bookingKey(row.booking_ref, row.guest_id, row.host_id))?.space_name || '',
  space_id: Number(row.space_id) || null,
  preview: row.last_message_text === null || row.last_message_text === undefined ? ''
    : parsePayload(row.last_message_text).deleted_at ? 'This message was deleted'
      : parsePayload(row.last_message_text).text || (parsePayload(row.last_message_text).image ? 'Photo' : ''),
});

/** Identifies a booking reference within the participants' conversation. */
const bookingKey = (ref, guest, host) => `${ref}:${guest}:${host}`;

/** Resolves primary row IDs first, then matches legacy public references to the correct participants. */
async function bookingLabels(rows) {
  const refs = [...new Set(rows.map(row => Number(row.booking_ref ?? row.booking_id)).filter(id => Number.isInteger(id) && id > 0))];
  const result = new Map();
  if (!refs.length) return result;
  const primary = await select('SELECT id, booking_id, user_id, space_owner_id, space_name FROM dtm_booking WHERE id IN (:refs)', { refs });
  const byId = new Map(primary.map(row => [Number(row.id), row]));
  const codes = refs.filter(ref => !byId.has(ref)).map(String);
  const byParticipants = new Map();
  if (codes.length) {
    const legacy = await select('SELECT id, booking_id, user_id, space_owner_id, space_name FROM dtm_booking WHERE booking_id IN (:codes) ORDER BY id DESC', { codes });
    for (const row of legacy) {
      const key = bookingKey(row.booking_id, row.user_id, row.space_owner_id);
      if (!byParticipants.has(key)) byParticipants.set(key, row);
    }
  }
  for (const wanted of rows) {
    const ref = Number(wanted.booking_ref ?? wanted.booking_id);
    const key = bookingKey(ref, wanted.guest_id, wanted.host_id);
    const row = byId.get(ref) || byParticipants.get(key);
    if (row) result.set(key, { number: String(row.booking_id || row.id), row_id: Number(row.id), space_name: row.space_name || '' });
  }
  return result;
}

async function list(q, paging, revealed = false) {
  const where = ['1=1'];
  const params = {};
  for (const key of ['guest_id', 'host_id']) if (q[key]) { where.push(`c.${key} = :${key}`); params[key] = q[key]; }
  if (q.status !== undefined) { where.push('c.status = :status'); params.status = q.status; }
  if (q.activity_from) { where.push('c.last_activity >= :activity_from'); params.activity_from = q.activity_from; }
  if (q.activity_to) { where.push('c.last_activity < DATE_ADD(:activity_to, INTERVAL 1 DAY)'); params.activity_to = q.activity_to; }
  if (q.booking_id) { where.push(`EXISTS (SELECT 1 FROM dtm_chat_master x JOIN dtm_booking target ON target.id = :booking_id
    WHERE x.dog_owner_id <=> c.guest_id AND x.space_owner_id <=> c.host_id AND
    (x.booking_id = target.id OR (CAST(x.booking_id AS CHAR) = target.booking_id
      AND x.dog_owner_id = target.user_id AND x.space_owner_id = target.space_owner_id
      AND NOT EXISTS (SELECT 1 FROM dtm_booking primary_booking WHERE primary_booking.id = x.booking_id))))`); params.booking_id = q.booking_id; }
  if (q.space_id) { where.push('EXISTS (SELECT 1 FROM dtm_chat_master x WHERE x.dog_owner_id <=> c.guest_id AND x.space_owner_id <=> c.host_id AND x.space_id = :space_id)'); params.space_id = q.space_id; }
  let notice = null;
  const terms = String(q.search || '').trim().split(/\s+/).filter(Boolean).slice(0, 10);
  for (const [i, term] of terms.entries()) {
    params[`search${i}`] = like(term);
    const clauses = [`guest.firstname LIKE :search${i} COLLATE utf8mb4_unicode_ci`, `host.firstname LIKE :search${i} COLLATE utf8mb4_unicode_ci`, `CAST(c.id AS CHAR) LIKE :search${i}`,
      `CAST(c.guest_id AS CHAR) LIKE :search${i}`, `CAST(c.host_id AS CHAR) LIKE :search${i}`,
      `EXISTS (SELECT 1 FROM dtm_chat_master x LEFT JOIN dtm_booking b ON b.id = x.booking_id LEFT JOIN dtm_spaces s ON s.id = x.space_id WHERE x.dog_owner_id <=> c.guest_id AND x.space_owner_id <=> c.host_id AND (CAST(x.booking_id AS CHAR) LIKE :search${i} OR b.booking_id LIKE :search${i} OR CAST(x.space_id AS CHAR) LIKE :search${i} OR s.name LIKE :search${i} COLLATE utf8mb4_unicode_ci))`,
      `EXISTS (SELECT 1 FROM dtm_chat_master x JOIN dtm_chat_records r ON r.chat_id = x.id WHERE x.dog_owner_id <=> c.guest_id AND x.space_owner_id <=> c.host_id AND r.chat_text LIKE :search${i} COLLATE utf8mb4_unicode_ci)`];
    const found = await identity.search(term, { names: true });
    if (found.ok && found.ids.length) { params[`identity${i}`] = found.ids; clauses.push(`(c.guest_id IN (:identity${i}) OR c.host_id IN (:identity${i}))`); }
    if (!found.ok) notice = 'Identity search is temporarily unavailable. Other conversation fields still work.';
    where.push(`(${clauses.join(' OR ')})`);
  }
  const filters = where.join(' AND ');
  const condition = q.archived ? `${filters} AND c.archived ${q.archived === 'yes' ? '<>' : '='} 0` : filters;
  const [[count]] = await sequelize.query(`SELECT SUM(c.archived = 0) AS active_count, SUM(c.archived <> 0) AS archive_count,
    COUNT(*) AS total FROM ${pairFrom} WHERE ${filters}`, { replacements: params });
  const tabs = [
    { value: 'no', label: 'Active', count: Number(count.active_count || 0) },
    { value: 'yes', label: 'Archive', count: Number(count.archive_count || 0) },
  ];
  const total = q.archived ? tabs.find(tab => tab.value === q.archived).count : Number(count.total);
  const sort = sortColumns[paging.sort] || sortColumns.last_activity;
  const order = paging.order === 'asc' ? 'ASC' : 'DESC';
  const rows = await select(`SELECT c.*, guest.firstname AS guest_firstname, guest.lastname AS guest_lastname,
    host.firstname AS host_firstname, host.lastname AS host_lastname, ${messageCount} AS message_count,
    ${latestMessage} AS last_message_text, ${latestMessageId} AS last_message_id, ${latestBookingRef} AS booking_ref,
    ${latestSpaceId} AS space_id, space.name AS space_name, space.state, space.latitude, space.longitude, host.usertimezone AS hostUserTimeZone
    FROM ${pairFrom} LEFT JOIN dtm_spaces space ON space.id = ${latestSpaceId}
    WHERE ${condition} ORDER BY ${sort} ${order}, c.id ${order} LIMIT :limit OFFSET :offset`,
  { ...params, limit: paging.limit, offset: paging.offset });
  const events = q.include_space_time === false ? [] : rows.flatMap(row => {
    const context = { guest: row.guest_id, host: row.host_id, space: row.common_space_id ? row : null };
    return [{ ...context, at: row.last_activity, source: 'sydney' }, { ...context, at: row.started_at, source: 'utc' }];
  });
  const [lookup, bookings, times] = await Promise.all([listLookup(rows, revealed), bookingLabels(rows), eventSpaceTimes(events)]);
  return { rows: rows.map((r, i) => ({ ...shapeConversation(r, lookup, revealed, bookings),
    last_space_time: times[i * 2] ?? null, started_space_time: times[i * 2 + 1] ?? null })), total, tabs, selected_archive: q.archived || null, page: paging.page, perPage: paging.perPage,
    ...listIdentity(revealed, lookup), notice: [notice, rows.length ? listIdentityNotice(revealed, lookup) : null].filter(Boolean).join(' ') || null };
}

async function participantOptions(kind, q, revealed = false) {
  const column = kind === 'hosts' ? 'space_owner_id' : 'dog_owner_id';
  const ids = q.ids ? [...new Set(q.ids.split(',').map(Number))].filter((value) => Number.isInteger(value) && value > 0).slice(0, 500) : [];
  const perPage = ids.length || 25;
  const page = q.page || 1;
  const params = { limit: perPage, offset: (page - 1) * perPage };
  const where = [`EXISTS (SELECT 1 FROM dtm_chat_master m WHERE m.${column} = u.id)`];
  let notice = null;
  if (ids.length) { where.push('u.id IN (:ids)'); params.ids = ids; }
  if (q.search && !ids.length) {
    /* Owner, 18 Dec 2026: every word must be found, each in the first name, inside the customer number (as the chat
       list does) or, through the sign-in index, in the real surname, email or mobile. */
    const { words, unavailable } = await wordsWithPeople(q.search, (text) => identity.search(text, { names: true }));
    const found = wordGroups(words, (w) => [`u.firstname LIKE ${w.like} COLLATE utf8mb4_unicode_ci`, `CAST(u.id AS CHAR) LIKE ${w.like}`,
      ...(w.people ? [`u.id IN (${w.people})`] : [])]);
    if (found.sql) { where.push(found.sql); Object.assign(params, found.replacements); }
    if (unavailable) notice = 'Identity search is temporarily unavailable. First name and customer number still work.';
  }
  const condition = where.join(' AND ');
  const [[count]] = await sequelize.query(`SELECT COUNT(*) AS total FROM dtm_user u WHERE ${condition}`, { replacements: params });
  const rows = await select(`SELECT u.id, u.firstname, u.lastname, u.email FROM dtm_user u WHERE ${condition} ORDER BY u.firstname, u.id LIMIT :limit OFFSET :offset`, params);
  /* After the access code the picker shows real surnames and emails too (owner, 4 Dec 2026), read as a list's are. */
  const lookup = revealed ? await identity.forList(rows.map((row) => row.id)) : null;
  return { rows: rows.map((row) => { const shown = showsReal(revealed, lookup, row.id); const real = shown ? lookup.byId.get(Number(row.id)) : null;
    return { id: Number(row.id), label: [row.firstname, shown ? real?.lastname : row.lastname].filter(Boolean).join(' ') || `Customer #${row.id}`,
      detail: shown ? real?.email || '' : row.email || '' }; }), total: Number(count.total), page, perPage,
    notice: [notice, listIdentityNotice(revealed, lookup)].filter(Boolean).join(' ') || null, ...listIdentity(revealed, lookup) };
}

async function spaceOptions(q) {
  const ids = q.ids ? [...new Set(q.ids.split(',').map(Number))].filter((value) => Number.isInteger(value) && value > 0).slice(0, 500) : [];
  const perPage = ids.length || 25;
  const page = q.page || 1;
  const params = { limit: perPage, offset: (page - 1) * perPage };
  const where = ['EXISTS (SELECT 1 FROM dtm_chat_master m WHERE m.space_id = s.id)'];
  if (ids.length) { where.push('s.id IN (:ids)'); params.ids = ids; }
  if (q.search && !ids.length) {
    // Every word must be found in the space's name, suburb, state or postcode, or inside its id or number.
    const found = wordGroups(searchWords(q.search).map((text) => ({ text })), (w) => [
      ...['s.name', 's.suburb', 's.state', 's.postcode'].map((column) => `${column} LIKE ${w.like} COLLATE utf8mb4_unicode_ci`),
      `CAST(s.id AS CHAR) LIKE ${w.like}`, `CAST(s.space_id AS CHAR) LIKE ${w.like}`]);
    if (found.sql) { where.push(found.sql); Object.assign(params, found.replacements); }
  }
  const condition = where.join(' AND ');
  const [[count]] = await sequelize.query(`SELECT COUNT(*) AS total FROM dtm_spaces s WHERE ${condition}`, { replacements: params });
  const rows = await select(`SELECT s.id, s.space_id, s.name, s.suburb, s.state FROM dtm_spaces s WHERE ${condition} ORDER BY s.name, s.id LIMIT :limit OFFSET :offset`, params);
  return { rows: rows.map((row) => ({ id: Number(row.id), label: row.name || `Space #${row.id}`,
    detail: [row.suburb, row.state, row.space_id ? `No. ${row.space_id}` : ''].filter(Boolean).join(' · ') })),
  total: Number(count.total), page, perPage };
}

const bookingMatch = `(m.booking_id = b.id OR (CAST(m.booking_id AS CHAR) = b.booking_id
  AND m.dog_owner_id = b.user_id AND m.space_owner_id = b.space_owner_id
  AND NOT EXISTS (SELECT 1 FROM dtm_booking primary_booking WHERE primary_booking.id = m.booking_id)))`;
async function bookingOptions(q) {
  const ids = q.ids ? [...new Set(q.ids.split(',').map(Number))].filter((value) => Number.isInteger(value) && value > 0).slice(0, 500) : [];
  const perPage = ids.length || 25;
  const page = q.page || 1;
  const params = { limit: perPage, offset: (page - 1) * perPage };
  const where = [`EXISTS (SELECT 1 FROM dtm_chat_master m WHERE ${bookingMatch})`];
  if (ids.length) { where.push('b.id IN (:ids)'); params.ids = ids; }
  if (q.search && !ids.length) {
    // Every word must be found in the booking code, inside the booking's id or in its space name.
    const found = wordGroups(searchWords(q.search).map((text) => ({ text })), (w) => [`b.booking_id LIKE ${w.like}`,
      `CAST(b.id AS CHAR) LIKE ${w.like}`, `b.space_name LIKE ${w.like} COLLATE utf8mb4_unicode_ci`]);
    if (found.sql) { where.push(found.sql); Object.assign(params, found.replacements); }
  }
  const condition = where.join(' AND ');
  const [[count]] = await sequelize.query(`SELECT COUNT(*) AS total FROM dtm_booking b WHERE ${condition}`, { replacements: params });
  const rows = await select(`SELECT b.id, b.booking_id, b.space_name FROM dtm_booking b WHERE ${condition} ORDER BY b.id DESC LIMIT :limit OFFSET :offset`, params);
  return { rows: rows.map((row) => ({ id: Number(row.id), label: `Booking #${row.booking_id || row.id}`, detail: row.space_name || '' })),
    total: Number(count.total), page, perPage };
}

async function pair(id, includeMasters = true) {
  const [anchor] = await select('SELECT id, dog_owner_id, space_owner_id FROM dtm_chat_master WHERE id = :id LIMIT 1', { id });
  if (!anchor) return null;
  if (!includeMasters) return { id: Number(anchor.id), guest_id: Number(anchor.dog_owner_id), host_id: Number(anchor.space_owner_id), masters: [] };
  const rows = await select(`SELECT m.id, m.booking_id, m.space_id, m.status, ${bothArchived("m.")} AS archive, m.on_date, m.last_chat_date,
    s.name AS space_name, s.state, s.latitude, s.longitude, host.usertimezone AS hostUserTimeZone FROM dtm_chat_master m
    LEFT JOIN dtm_spaces s ON s.id = m.space_id LEFT JOIN dtm_user host ON host.id = m.space_owner_id
    WHERE m.dog_owner_id <=> :guest_id AND m.space_owner_id <=> :host_id ORDER BY m.id`,
    { guest_id: anchor.dog_owner_id, host_id: anchor.space_owner_id });
  return { id: Number(rows[0].id), guest_id: Number(anchor.dog_owner_id), host_id: Number(anchor.space_owner_id), masters: rows };
}

async function one(id, revealed = false) {
  const found = await pair(id);
  if (!found) return fail(404, 'not_found', 'That conversation does not exist.');
  const [names] = await select(`SELECT g.firstname AS guest_firstname, g.lastname AS guest_lastname,
    h.firstname AS host_firstname, h.lastname AS host_lastname FROM dtm_user g, dtm_user h WHERE g.id = :guest_id AND h.id = :host_id LIMIT 1`, found);
  const [lookup, bookings] = await Promise.all([personLookup([found], revealed), bookingLabels(found.masters.map((master) => ({ ...master, guest_id: found.guest_id, host_id: found.host_id })))]);
  const latestBooking = [...found.masters].reverse().find((master) => Number(master.booking_id) > 0);
  const latestSpace = [...found.masters].reverse().find((master) => Number(master.space_id) > 0);
  const booking = bookings.get(bookingKey(latestBooking?.booking_id, found.guest_id, found.host_id));
  return ok('Conversation', 'chat_conversation', {
    id: found.id, guest: person(found.guest_id, names?.guest_firstname, names?.guest_lastname, lookup, revealed),
    host: person(found.host_id, names?.host_firstname, names?.host_lastname, lookup, revealed),
    booking_number: booking?.number || '', space_name: latestSpace?.space_name || booking?.space_name || '',
    masters: found.masters.map((m) => ({ id: Number(m.id), booking_id: m.booking_id ? Number(m.booking_id) : null,
      booking_row_id: bookings.get(bookingKey(m.booking_id, found.guest_id, found.host_id))?.row_id || null,
      booking_number: bookings.get(bookingKey(m.booking_id, found.guest_id, found.host_id))?.number || '',
      space_id: m.space_id ? Number(m.space_id) : null, space_name: m.space_name || '', status: String(m.status), archived: Number(m.archive) === 1,
      started_at: m.on_date, last_activity: m.last_chat_date })),
  });
}

const messageFrom = 'FROM dtm_chat_records r JOIN dtm_chat_master m ON m.id = r.chat_id WHERE m.dog_owner_id <=> :guest_id AND m.space_owner_id <=> :host_id';
const messageFields = 'r.id, r.chat_id, r.chat_user_id, r.msg_to, r.chat_content_type, r.chat_text, r.chat_reply_text, r.reply_id, r.chat_datetime, r.timestamp, r.read_status';
const shapeMessage = (r, pairInfo, booking) => {
  const payload = parsePayload(r.chat_text);
  const reply = parsePayload(r.chat_reply_text);
  return { id: Number(r.id), chat_id: Number(r.chat_id), sender_id: Number(r.chat_user_id), receiver_id: Number(r.msg_to) || null,
    sender: Number(r.chat_user_id) === pairInfo.guest_id ? 'Guest' : Number(r.chat_user_id) === pairInfo.host_id ? 'Host' : 'Unknown',
    type: r.chat_content_type || 't', text: payload.deleted_at ? '' : payload.text,
    image: payload.deleted_at ? '' : payload.image, edited_at: payload.edited_at, deleted_at: payload.deleted_at,
    reply_id: Number(r.reply_id) || null, reply_text: reply.deleted_at ? '' : reply.text, sent_at: r.chat_datetime,
    sent_space_time: booking ? spaceTime(messageInstant(r.chat_datetime, r.timestamp), booking) : null,
    read: String(r.read_status || '0') === '1' };
};

async function messages(id, paging) {
  const found = await pair(id, paging.includeSpaceTime !== false);
  if (!found) return fail(404, 'not_found', 'That conversation does not exist.');
  const params = { guest_id: found.guest_id, host_id: found.host_id };
  // Every word must be in the message, in any order (owner, 18 Dec 2026).
  const typed = wordGroups(searchWords(paging.search).map((text) => ({ text })), (w) => [`r.chat_text LIKE ${w.like} COLLATE utf8mb4_unicode_ci`]);
  const condition = typed.sql ? ` AND ${typed.sql}` : '';
  Object.assign(params, typed.replacements);
  const limit = paging.limit || paging.perPage || 50;
  const cursor = paging.beforeId ? ' AND r.id < :before_id' : '';
  const rows = await select(`SELECT ${messageFields} ${messageFrom}${condition}${cursor} ORDER BY r.id DESC LIMIT :fetch_limit`,
    { ...params, ...(paging.beforeId ? { before_id: paging.beforeId } : {}), fetch_limit: limit + 1 });
  const hasMore = rows.length > limit;
  const visible = rows.slice(0, limit).reverse();
  const total = hasMore || paging.beforeId
    ? Number((await select(`SELECT COUNT(*) AS total ${messageFrom}${condition}`, params))[0].total)
    : visible.length;
  const masters = new Map(found.masters.filter(m => Number(m.space_id) > 0).map(m => [Number(m.id), m]));
  const times = paging.includeSpaceTime === false ? [] : await eventSpaceTimes(visible.map(r => ({ guest: found.guest_id, host: found.host_id, at: messageInstant(r.chat_datetime, r.timestamp),
    source: 'utc', space: masters.get(Number(r.chat_id)) })));
  return ok('Conversation messages', 'chat_messages', { rows: visible.map((r, i) => ({ ...shapeMessage(r, found), sent_space_time: times[i] ?? null })),
    total, has_more: hasMore, next_before_id: hasMore && visible.length ? Number(visible[0].id) : null,
    page: 1, per_page: limit, total_pages: Math.max(1, Math.ceil(total / limit)) });
}

const csvCell = (value) => {
  let text = value instanceof Date ? value.toISOString() : String(value ?? '');
  if (/^[\s\u0000-\u001f]*[=+@-]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
};
const csvHeader = 'Message ID,Chat ID,Sender,Sender ID,Recipient ID,Sent at (UTC),Type,Message,Image,Reply to,Reply text,Edited at (UTC),Deleted at (UTC),Read\r\n';
function csvRow(r, pairInfo) {
  const item = shapeMessage(r, pairInfo);
  return [item.id, item.chat_id, item.sender, item.sender_id, item.receiver_id, item.sent_at, item.type,
    item.deleted_at ? 'This message was deleted' : item.text, item.image, item.reply_id, item.reply_text,
    item.edited_at, item.deleted_at, item.read ? 'Yes' : 'No'].map(csvCell).join(',') + '\r\n';
}
const csvFor = (rows, pairInfo) => csvHeader + rows.map((r) => csvRow(r, pairInfo)).join('');

const nextDay = (day) => {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, date + 1)).toISOString().slice(0, 10);
};
function exportWindow(range = {}) {
  const clauses = [];
  const params = {};
  if (range.from) { clauses.push('r.chat_datetime >= :from_utc'); params.from_utc = dayStartUtc(range.from); }
  if (range.to) { clauses.push('r.chat_datetime < :to_utc'); params.to_utc = dayStartUtc(nextDay(range.to)); }
  return { condition: clauses.length ? ` AND ${clauses.join(' AND ')}` : '', params };
}
async function exportPlan(id, range = {}) {
  const found = await pair(id);
  if (!found) return fail(404, 'not_found', 'That conversation does not exist.');
  const window = exportWindow(range);
  const params = { guest_id: found.guest_id, host_id: found.host_id, ...window.params };
  const [[count]] = await sequelize.query(`SELECT COUNT(*) AS total ${messageFrom}${window.condition}`, { replacements: params });
  if (Number(count.total) === 0 && (range.from || range.to)) return fail(404, 'no_messages', 'No messages match that date range. Choose another range.');
  return ok('Conversation export ready.', 'chat_export_plan', { pair: found, params, condition: window.condition, total: Number(count.total), from: range.from || '', to: range.to || '' });
}
async function exportRows(plan, write, actor) {
  const found = plan.pair;
  const params = plan.params;
  write('\uFEFF' + csvHeader);
  let after = 0;
  while (true) {
    const rows = await select(`SELECT ${messageFields} ${messageFrom}${plan.condition} AND r.id > :after ORDER BY r.id ASC LIMIT 500`, { ...params, after });
    for (const row of rows) write(csvRow(row, found));
    if (rows.length < 500) break;
    after = Number(rows.at(-1).id);
  }
  if (actor) await log.writeActivity({ user: actor.user, logType: 'Chat conversation exported',
    description: `Conversation ${found.id} exported by admin ${actor.id}`, newData: { conversation_id: found.id, from: plan.from, to: plan.to, message_count: plan.total } });
  return ok('Conversation exported.', 'chat_export', { id: found.id });
}

async function changeMessage(id, messageId, action, body, actor) {
  return withNamedLock(`admin-chat-message:${messageId}`, 'This message is being changed. Try again in a moment.', async () => {
    const found = await pair(id);
    if (!found) return fail(404, 'not_found', 'That conversation does not exist.');
    const result = await sequelize.transaction(async (transaction) => {
      const [row] = await select(`SELECT ${messageFields} ${messageFrom} AND r.id = :message_id LIMIT 1 FOR UPDATE`,
        { guest_id: found.guest_id, host_id: found.host_id, message_id: messageId }, transaction);
      if (!row) return fail(404, 'not_found', 'That message is not in this conversation.');
      const old = parsePayload(row.chat_text);
      if (old.deleted_at) return fail(409, 'already_deleted', 'This message was already deleted.');
      let next;
      if (action === 'delete') next = { txt: '', img: '', deleted_at: new Date().toISOString() };
      else {
        if (!old.text && !old.image) return fail(400, 'empty_message', 'This message has no content to edit.');
        next = { txt: body.text.trim(), img: old.image, edited_at: new Date().toISOString() };
      }
      const contentType = action === 'delete' ? 't' : row.reply_id ? (next.img ? 'ri' : 'rt') : next.img ? 'it' : 't';
      await sequelize.query('UPDATE dtm_chat_records SET chat_text = :payload, chat_content_type = :content_type WHERE id = :id AND chat_id = :chat_id',
        { replacements: { payload: JSON.stringify(next), content_type: contentType, id: messageId, chat_id: row.chat_id }, transaction });
      return ok(action === 'delete' ? 'Message deleted.' : 'Message updated.', action === 'delete' ? 'chat_message_deleted' : 'chat_message_updated', { id: Number(messageId) });
    });
    if (result.status === '1') await log.writeActivity({ user: actor.user, logType: action === 'delete' ? 'Chat message deleted' : 'Chat message edited',
      description: `Message ${messageId} in conversation ${found.id} ${action === 'delete' ? 'deleted' : 'edited'} by admin ${actor.id}`,
      newData: { conversation_id: found.id, message_id: Number(messageId), action } });
    return result;
  });
}

module.exports = { messageFields, messageInstant, shapeMessage, list, participantOptions, spaceOptions, bookingOptions, one, pair, messages, exportWindow, exportPlan, exportRows, changeMessage, parsePayload, csvFor, sortColumns, bookingLabels };
