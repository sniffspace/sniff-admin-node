// Reviews, all three kinds the site has (dtm_review.review_type):
//   1 = a guest about a SPACE   (space_dog_id = space id, space_dog_owner_id = host)
//   2 = a host about a GUEST    (space_dog_id = the guest's user id)  - the new app's kind
//   0 = a host about a DOG      (space_dog_id = dog id, space_dog_owner_id = the dog's owner) - the old site's kind
// booking_id is the booking ROW id (BUG-1428, 100% of live rows). Every filter
// is plain SQL on indexed columns where one exists; the review table is small
// (7.7k rows live) so a text search scans it with a time limit.
const { sequelize } = require("../../bootstrap/database");
const { numberMatches, anywhere, isNumber, searchWords } = require("../../helpers/search.helper");

const KINDS = Object.freeze({ space: 1, guest: 2, dog: 0 });
const KIND_OF_TYPE = Object.freeze({ 1: "space", 2: "guest", 0: "dog" });

/* Sort names are the row's field names. */
const SORTS = Object.freeze({ id: "r.id", created: "r.created_dt", rating: "r.rattings" });

/* The space a review belongs to: its target for a space review, the booking's space otherwise. */
const SPACE_OF = "(CASE WHEN r.review_type = 1 THEN r.space_dog_id ELSE b.space_id END)";
/* The host and the guest of the review, whichever way it was written. */
const HOST_OF = "(CASE WHEN r.review_type = 1 THEN r.space_dog_owner_id ELSE r.user_id END)";
const GUEST_OF = "(CASE WHEN r.review_type = 1 THEN r.user_id WHEN r.review_type = 2 THEN r.space_dog_id ELSE r.space_dog_owner_id END)";

const FROM = `FROM dtm_review r
  LEFT JOIN dtm_booking b ON b.id = r.booking_id`;
const ROW_FROM = `${FROM}
  LEFT JOIN dtm_spaces s ON s.id = ${SPACE_OF}
  LEFT JOIN dtm_user h ON h.id = s.userid`;

const buildWhere = (f) => {
  const where = ["r.review_type IN (0, 1, 2)"];
  const params = {};
  if (f.kinds && f.kinds.length) {
    where.push("r.review_type IN (:types)");
    params.types = f.kinds.map((k) => KINDS[k]);
  }
  if (f.status === "shown") where.push("r.status = '1'");
  if (f.status === "hidden") where.push("r.status = '0'");
  if (f.rating_min !== undefined) {
    where.push("r.rattings >= :ratingMin");
    params.ratingMin = f.rating_min;
  }
  if (f.rating_max !== undefined) {
    where.push("r.rattings <= :ratingMax");
    params.ratingMax = f.rating_max;
  }
  /* created_dt is Sydney wall clock (the app's siteLocalNow, the old site's date()), so whole days compare as text. */
  if (f.created_from) {
    where.push("r.created_dt >= :createdFrom");
    params.createdFrom = `${f.created_from} 00:00:00`;
  }
  if (f.created_to_exclusive) {
    where.push("r.created_dt < :createdTo");
    params.createdTo = `${f.created_to_exclusive} 00:00:00`;
  }
  if (f.space_id) {
    /* Both halves use an index: the target for space reviews, the booking's space for the others. */
    where.push("((r.review_type = 1 AND r.space_dog_id = :spaceId) OR (r.review_type IN (0, 2) AND b.space_id = :spaceId))");
    params.spaceId = f.space_id;
  }
  if (f.host_id) {
    where.push("((r.review_type = 1 AND r.space_dog_owner_id = :hostId) OR (r.review_type IN (0, 2) AND r.user_id = :hostId))");
    params.hostId = f.host_id;
  }
  if (f.guest_id) {
    where.push(`${GUEST_OF} = :guestId`);
    params.guestId = f.guest_id;
  }
  if (f.booking) {
    where.push("(r.booking_id = :bookingRow OR b.booking_id = :bookingCode)");
    params.bookingRow = /^\d+$/.test(f.booking) ? Number(f.booking) : -1;
    params.bookingCode = f.booking;
  }
  if (f.anonymous === "1") where.push("r.display_anonymous = '1'");
  if (f.anonymous === "0") where.push("(r.display_anonymous = '0' OR r.display_anonymous IS NULL)");
  if (f.has_text === "1") where.push("TRIM(COALESCE(r.review_text, '')) <> ''");
  if (f.has_text === "0") where.push("TRIM(COALESCE(r.review_text, '')) = ''");
  /* Owner, 18 Dec 2026: every word typed must be found (AND), each in any field (OR), anywhere inside the review
     text, the space name or the booking code ("96B" finds 50096B); a number word is also the review id exactly. */
  const words = Array.isArray(f.words) ? f.words : searchWords(f.search).map((text) => ({ text }));
  if (words.length) {
    const groups = words.map((word, i) => {
      params[`like${i}`] = anywhere(word.text);
      const parts = [
        `r.review_text LIKE :like${i} COLLATE utf8mb4_unicode_ci`,
        `b.booking_id LIKE :like${i}`,
        `EXISTS (SELECT 1 FROM dtm_spaces sx WHERE sx.id = ${SPACE_OF} AND sx.name LIKE :like${i} COLLATE utf8mb4_unicode_ci)`,
      ];
      if (isNumber(word.text)) {
        parts.push(...numberMatches(["r.id"], `:num${i}`, `:like${i}`));
        params[`num${i}`] = Number(word.text);
      }
      if (word.people && word.people.length) {
        parts.push(`r.user_id IN (:people${i})`, `${GUEST_OF} IN (:people${i})`, `${HOST_OF} IN (:people${i})`);
        params[`people${i}`] = word.people;
      }
      return `(${parts.join(" OR ")})`;
    });
    where.push(`(${groups.join(" AND ")})`);
  }
  return { sql: where.join(" AND "), params };
};

const SELECT = `SELECT r.id, r.review_type, r.user_id, r.booking_id, r.display_anonymous, r.customer_fullname, r.space_dog_id, r.space_dog_owner_id,
    r.rattings, r.review_text, r.created_dt, r.status,
    b.booking_id AS booking_code, b.booking_date, ${SPACE_OF} AS space_id,
    s.id AS linked_space_id, s.name AS space_name, s.state, s.latitude, s.longitude, h.usertimezone AS hostUserTimeZone,
    CASE WHEN b.space_id = ${SPACE_OF} THEN b.booking_time_zone END AS storedBookingTimeZone,
    (SELECT d.name FROM dtm_dogs d WHERE r.review_type = 0 AND d.id = r.space_dog_id) AS dog_name,
    (SELECT u.firstname FROM dtm_user u WHERE u.id = r.user_id) AS reviewer_firstname,
    (SELECT u.firstname FROM dtm_user u WHERE u.id = ${GUEST_OF}) AS guest_firstname,
    (SELECT u.firstname FROM dtm_user u WHERE u.id = ${HOST_OF}) AS host_firstname,
    ${GUEST_OF} AS guest_id, ${HOST_OF} AS host_id`;

const queries = {
  async list(filters, paging) {
    const { sql, params } = buildWhere(filters);
    const order = `${SORTS[paging.sort] || SORTS.created} ${paging.order === "asc" ? "ASC" : "DESC"}, r.id ${paging.order === "asc" ? "ASC" : "DESC"}`;
    const [rows] = await sequelize.query(`${SELECT.replace("SELECT", "SELECT /*+ MAX_EXECUTION_TIME(8000) */")} ${ROW_FROM} WHERE ${sql} ORDER BY ${order} LIMIT :limit OFFSET :offset`, {
      replacements: { ...params, limit: paging.limit, offset: paging.offset },
    });
    return rows;
  },
  async count(filters) {
    const { sql, params } = buildWhere(filters);
    const [[row]] = await sequelize.query(`SELECT /*+ MAX_EXECUTION_TIME(8000) */ COUNT(*) AS n ${FROM} WHERE ${sql}`, { replacements: params });
    return Number(row.n);
  },
  /** How many of each kind and status match the other filters - the numbers on the kind tabs. */
  async summary(filters) {
    const { sql, params } = buildWhere({ ...filters, kinds: undefined, status: undefined });
    const [rows] = await sequelize.query(
      `SELECT /*+ MAX_EXECUTION_TIME(8000) */ r.review_type AS type, r.status, COUNT(*) AS n, SUM(r.rattings) AS total ${FROM} WHERE ${sql} GROUP BY r.review_type, r.status`,
      { replacements: params },
    );
    return rows;
  },
  /** The figure a space or dog review counts towards, as stored. */
  async targetFigures(kind, id) {
    const table = kind === "space" ? "dtm_spaces" : "dtm_dogs";
    const [rows] = await sequelize.query(`SELECT avg_rating, total_review FROM ${table} WHERE id = :id`, { replacements: { id } });
    return rows[0] || null;
  },
  async one(id) {
    const [rows] = await sequelize.query(`${SELECT} ${ROW_FROM} WHERE r.id = :id AND r.review_type IN (0, 1, 2)`, { replacements: { id } });
    return rows[0] || null;
  },
};

module.exports = { queries, buildWhere, KINDS, KIND_OF_TYPE, SORTS, SPACE_OF };
