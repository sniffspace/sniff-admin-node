const { numberMatches, anywhere, isNumber } = require('../../helpers/search.helper');
const { sequelize } = require('../../bootstrap/database');

/* A dog's status, worked out ONCE, here in SQL, in the order the admin has always used: a draft, a dog
   its owner switched off, an unknown suspension value, a suspended dog, an expired vaccination date,
   otherwise active. The list's badge and row colour, its Status filter and its Status sort all come
   from this one expression, so they can never disagree (owner, 3 Dec 2026: no mismatch anywhere).
   `:today` is the site day (Sydney), as everywhere else in this module. */
/* "Draft" is the admin's own label for a dog it created that is still switched off; the app never reads the
   draft flag, so once the dog is switched on (here or in the app) it shows its real status. */
const STATE_SQL = `(CASE WHEN d.draft = 1 AND COALESCE(d.isactive, 0) <> 1 THEN 'draft'
  WHEN COALESCE(d.isactive, 0) <> 1 THEN 'inactive'
  WHEN d.suspend IS NULL OR d.suspend NOT IN ('0', '1') THEN 'review'
  WHEN d.suspend = '1' THEN 'suspended'
  WHEN d.vaccinationdate < :today THEN 'vaccination'
  ELSE 'active' END)`;
/** The statuses, in the order the Status sort puts them (ascending). */
const STATES = Object.freeze(['draft', 'inactive', 'review', 'suspended', 'vaccination', 'active']);
const STATE_RANK_SQL = `(CASE ${STATE_SQL} ${STATES.map((key, i) => `WHEN '${key}' THEN ${i + 1}`).join(' ')} END)`;

/* Every column of the list sorts here, on the server (owner, 3 Dec 2026: every sort comes from the API).
   `by` is what is compared, `empty` marks a row with nothing to show in that column - those rows go
   last whichever way the column is sorted - and every order ends on d.id, the table's one unique key,
   so paging can never repeat or skip a dog (BUG-1973). `join`: the owner's row is needed to sort. */
const SORTS = Object.freeze({
  id: { by: ['d.id'] },
  name: { by: ['d.name'], empty: "(d.name IS NULL OR TRIM(d.name) = '')" },
  breed: { by: ['d.breed'], empty: "(d.breed IS NULL OR TRIM(d.breed) = '')" },
  owner: { by: ['u.firstname', 'u.lastname', 'd.userid'], empty: "(u.id IS NULL OR u.firstname IS NULL OR TRIM(u.firstname) = '')", join: true },
  gender: { by: ['LOWER(TRIM(d.gender))'], empty: "(d.gender IS NULL OR TRIM(d.gender) = '')" },
  size: { by: ['d.size'], empty: '(d.size IS NULL OR d.size NOT IN (1, 2, 3, 4, 5))' },
  vaccination: { by: ['d.vaccinationdate'], empty: '(d.vaccinationdate IS NULL)' },
  created: { by: ['d.createddate'], empty: '(d.createddate IS NULL)' },
  status: { by: [STATE_RANK_SQL] },
});
const escapeLike = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * The ORDER BY of the list: empty values last, then the column in the asked direction, then the id.
 *
 * @param {{ sort?: string, order?: string }} paging - The validated sort key and direction.
 * @returns {string} The ORDER BY clause, without the keywords.
 */
const orderBy = ({ sort, order }) => {
  const { by, empty } = SORTS[sort] || SORTS.id;
  const direction = order === 'asc' ? 'ASC' : 'DESC';
  if (by[0] === 'd.id') return `d.id ${direction}`;
  return [...(empty ? [`${empty} ASC`] : []), ...by.map((column) => `${column} ${direction}`), `d.id ${direction}`].join(', ');
};

const buildWhere = (f = {}) => {
  const clauses = [];
  const params = {};
  if (f.owner_id) { clauses.push('d.userid = :ownerId'); params.ownerId = f.owner_id; }
  // The status shown on the badge, worked out by the same expression the list shows.
  if (f.state) { clauses.push(`${STATE_SQL} = :state`); params.state = f.state; params.today = f.today; }
  // BUG-2827 - live holds 'Male'/'Female' on 2,635 dogs beside 'male'/'female': matched by value, any case.
  if (f.gender) { clauses.push('LOWER(TRIM(d.gender)) = :gender'); params.gender = f.gender; }
  if (f.size) { clauses.push('d.size = :size'); params.size = f.size; }
  // BUG-2827 - any part of the breed, any case (owner: the filter needed the exact stored spelling).
  if (f.breed) { clauses.push('LOWER(d.breed) LIKE :breed'); params.breed = `%${escapeLike(f.breed.toLowerCase())}%`; }
  if (f.status === 'active') clauses.push('d.isactive = 1');
  if (f.status === 'inactive') clauses.push('(d.isactive = 0 OR d.isactive IS NULL)');
  if (f.status === 'draft') clauses.push('d.draft = 1');
  if (f.status === 'published') clauses.push('(d.draft = 0 OR d.draft IS NULL)');
  if (f.suspended === '1') clauses.push("d.suspend = '1'");
  if (f.suspended === '0') clauses.push("d.suspend = '0'");
  // "Needs review" is any value that is neither '0' nor '1' - the same test the status uses.
  if (f.suspended === 'invalid') clauses.push("(d.suspend IS NULL OR d.suspend NOT IN ('0', '1'))");
  if (f.vaccination === 'expired') { clauses.push('d.vaccinationdate < :today'); params.today = f.today; }
  if (f.vaccination === 'current') { clauses.push('d.vaccinationdate >= :today'); params.today = f.today; }
  if (f.vaccination === 'missing') clauses.push('d.vaccinationdate IS NULL');
  if (f.due_from) { clauses.push('d.vaccinationdate >= :vaccinationFrom'); params.vaccinationFrom = f.due_from; }
  if (f.due_to) { clauses.push('d.vaccinationdate <= :vaccinationTo'); params.vaccinationTo = f.due_to; }
  if (f.created_from) { clauses.push('d.createddate >= :createdFrom'); params.createdFrom = `${f.created_from} 00:00:00`; }
  if (f.created_to_exclusive) { clauses.push('d.createddate < :createdTo'); params.createdTo = `${f.created_to_exclusive} 00:00:00`; }
  if (f.search) {
    const numeric = /^\d{1,10}$/.test(f.search);
    const any = [];
    if (numeric) {
      any.push(...numberMatches(['d.id', 'd.dogid', 'd.userid'], ':searchId', ':idPart'));
      params.idPart = anywhere(f.search);
      params.searchId = Number(f.search);
    } else {
      // BUG-2829 - any part of the name, the BREED (not searched before) or the owner's first name.
      any.push('d.name LIKE :namePart COLLATE utf8mb4_unicode_ci', 'd.breed LIKE :namePart COLLATE utf8mb4_unicode_ci', 'EXISTS (SELECT 1 FROM dtm_user owner_search WHERE owner_search.id = d.userid AND owner_search.firstname LIKE :namePart COLLATE utf8mb4_unicode_ci)');
      params.namePart = `%${escapeLike(f.search)}%`;
    }
    if (f.owner_identity_ids?.length) {
      any.push('d.userid IN (:ownerIdentityIds)');
      params.ownerIdentityIds = f.owner_identity_ids;
    }
    if (f.booking_dog_ids?.length) {
      any.push('d.id IN (:bookingDogIds)');
      params.bookingDogIds = f.booking_dog_ids;
    }
    // Match each word on the same dog, including linked bookings and masked owners.
    const wordList = f.owner_words?.length >= 2 ? f.owner_words : f.search_words?.length >= 2 ? f.search_words.map((word) => ({ word, ids: [] })) : null;
    if (wordList) {
      const words = wordList.map(({ word, ids, linked }, i) => {
        params[`ownerWord${i}`] = `%${escapeLike(word)}%`;
        const anywhere = `(d.name LIKE :ownerWord${i} COLLATE utf8mb4_unicode_ci OR d.breed LIKE :ownerWord${i} COLLATE utf8mb4_unicode_ci OR EXISTS (SELECT 1 FROM dtm_user owner_word${i} WHERE owner_word${i}.id = d.userid AND owner_word${i}.firstname LIKE :ownerWord${i} COLLATE utf8mb4_unicode_ci))`;
        const alternatives = [];
        if (isNumber(word)) {
          params[`wordNumber${i}`] = Number(word);
          alternatives.push(...numberMatches(['d.id', 'd.dogid', 'd.userid'], `:wordNumber${i}`, `:ownerWord${i}`));
        }
        if (linked?.length) {
          params[`linkedDogs${i}`] = linked;
          alternatives.push(`d.id IN (:linkedDogs${i})`);
        }
        if (ids.length) {
          params[`ownerWordIds${i}`] = ids;
          alternatives.push(`d.userid IN (:ownerWordIds${i})`);
        }
        return alternatives.length ? `(${anywhere} OR ${alternatives.join(' OR ')})` : anywhere;
      });
      any.push(`(${words.join(' AND ')})`);
    }
    clauses.push(`(${any.join(' OR ')})`);
  }
  return { sql: clauses.length ? clauses.join(' AND ') : '1 = 1', params };
};

/* The status and the three flags the dog's page explains it with are read from SQL, by the same
   tests as the status filter and sort, so the page, the list, the filter and the sort agree. */
const COLUMNS = `d.id, d.dogid, d.userid, d.name, d.size, d.description, d.birthdate, d.gender, d.breed,
  d.weight, d.vaccinationdate, d.desexed, d.socialisation, d.energylevel, d.training_level,
  d.behaviourtraits, d.favouriteactivities, d.dog_image_url, d.draft, d.dogwaiver, d.dogwaivertime,
  d.createddate, d.updated_date, d.isactive, d.suspend, d.avg_rating, d.total_review,
  ${STATE_SQL} AS state_key, (d.suspend = '1') AS is_suspended, (d.suspend IS NULL OR d.suspend NOT IN ('0', '1')) AS is_suspension_unknown,
  (d.vaccinationdate < :today) AS is_vaccination_expired,
  u.firstname, u.lastname AS masked_lastname, u.email AS masked_email, u.mobile AS masked_mobile, u.id AS owner_row_id`;
const FROM = 'FROM dtm_dogs d LEFT JOIN dtm_user u ON u.id = d.userid';
const hint = '/*+ MAX_EXECUTION_TIME(8000) */';
const select = async (sql, replacements) => (await sequelize.query(sql, { replacements }))[0];
const queries = {
  async bookingDogIds(search) {
    const numeric = isNumber(search);
    const linked = await select(`SELECT ${hint} DISTINCT bd.dog_id FROM dtm_booking_dog bd
      JOIN dtm_booking b ON b.id = bd.booking_id WHERE bd.dog_id IS NOT NULL
      AND (b.booking_id LIKE :bookingCode${numeric ? ' OR CAST(b.id AS CHAR) LIKE :bookingCode OR b.id = :bookingRowId' : ''})`,
      { bookingCode: anywhere(search), ...(numeric ? { bookingRowId: Number(search) } : {}) });
    return linked.map((row) => Number(row.dog_id)).filter((id) => Number.isSafeInteger(id) && id > 0);
  },
  async list(f, paging) {
    const w = buildWhere(f);
    // The owner's row joins the page query only when the page is sorted by the owner.
    const ownerJoin = (SORTS[paging.sort] || SORTS.id).join ? ' LEFT JOIN dtm_user u ON u.id = d.userid' : '';
    // Page IDs first, then fetch wide dog/owner columns for only those IDs.
    return select(`SELECT ${hint} ${COLUMNS} FROM (SELECT d.id FROM dtm_dogs d${ownerJoin} WHERE ${w.sql} ORDER BY ${orderBy(paging)} LIMIT :limit OFFSET :offset) page JOIN dtm_dogs d ON d.id = page.id LEFT JOIN dtm_user u ON u.id = d.userid ORDER BY ${orderBy(paging)}`,
      { ...w.params, today: f.today, limit: paging.limit, offset: paging.offset });
  },
  async count(f) {
    const w = buildWhere(f);
    const [row] = await select(`SELECT ${hint} COUNT(*) AS n FROM dtm_dogs d WHERE ${w.sql}`, w.params);
    return Number(row.n || 0);
  },
  async one(id, today) {
    const rows = await select(`SELECT ${hint} ${COLUMNS} ${FROM} WHERE d.id = :id`, { id, today });
    return rows[0] || null;
  },
  async exportChunk(f, beforeId, limit = 500) {
    const w = buildWhere(f);
    const cursor = beforeId == null ? '' : ' AND d.id < :beforeId';
    return select(`SELECT ${hint} d.id, d.dogid, d.userid, d.name, d.breed, d.gender, d.size, d.vaccinationdate,
      d.isactive, d.suspend, d.draft, d.createddate, u.firstname, u.lastname AS masked_lastname, u.email AS masked_email, u.mobile AS masked_mobile
      ${FROM} WHERE ${w.sql}${cursor} ORDER BY d.id DESC LIMIT :limit`, { ...w.params, beforeId, limit });
  },
};

module.exports = { queries, buildWhere, orderBy, SORTS, STATE_SQL, STATES };
