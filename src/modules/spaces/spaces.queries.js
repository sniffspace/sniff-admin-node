// Spaces: the SQL. Read-only. Every value bound; only whitelisted columns reach
// ORDER BY (myAdmin pasted the request's o_field straight into SQL).
//
// Status - the app's own visibility rules (sniff-node spaceVisibility +
// spaceCalendarGate), decided in the app's order (draft, then inactive, then
// calendar):
//   draft        isdraft = 1                     (a draft is born isactive = 1)
//   inactive     isdraft = 0 AND isactive = 0
//   no_calendar  published and on, but no calendar row or no open weekday
//   live         isactive = 1 AND isdraft = 0 AND a calendar row AND >= 1 open weekday
// is_deleted is a DATETIME: only IS NULL means "not deleted".
const { sequelize } = require("../../bootstrap/database");
const { positiveInt } = require("../../config/env");

const hint = () => `/*+ MAX_EXECUTION_TIME(${positiveInt(process.env.LIST_QUERY_TIMEOUT_MS, 8000)}) */`;
const select = async (sql, replacements = {}) => {
  const [rows] = await sequelize.query(sql.replace("SELECT", `SELECT ${hint()}`), { replacements });
  return rows;
};

const OPEN_DAY = "(s.sunday = '1' OR s.monday = '1' OR s.tuesday = '1' OR s.wednesday = '1' OR s.thursday = '1' OR s.friday = '1' OR s.saturday = '1')";
const HAS_CALENDAR = `(EXISTS (SELECT 1 FROM dtm_calender c WHERE c.space_id = s.id) AND ${OPEN_DAY})`;
const STATUS_SQL = Object.freeze({
  draft: "s.isdraft = 1",
  inactive: "(s.isdraft = 0 AND s.isactive = 0)",
  no_calendar: `(s.isdraft = 0 AND s.isactive = 1 AND NOT ${HAS_CALENDAR})`,
  live: `(s.isdraft = 0 AND s.isactive = 1 AND ${HAS_CALENDAR})`,
});

/* Sort names are the list row's own field names, so a table column sorts by its key. */
const SORTS = Object.freeze({
  id: "s.id",
  name: "s.name",
  created: "s.createddate",
  live_since: "s.live_date",
  price_cents: "s.hourrate",
  rating: "s.avg_rating",
  max_dogs: "s.maxdogs",
  host_name: "u.firstname",
  /* The app's order of visibility: live, no opening hours, switched off, draft. */
  status: `(CASE WHEN s.isdraft = 1 THEN 4 WHEN s.isactive <> 1 THEN 3 WHEN ${"EXISTS (SELECT 1 FROM dtm_calender c WHERE c.space_id = s.id)"} AND (s.sunday = '1' OR s.monday = '1' OR s.tuesday = '1' OR s.wednesday = '1' OR s.thursday = '1' OR s.friday = '1' OR s.saturday = '1') THEN 1 ELSE 2 END)`,
});
const NULLABLE_SORTS = Object.freeze(["s.name", "s.createddate", "s.live_date", "s.hourrate", "s.avg_rating", "s.maxdogs", "u.firstname"]);
const TEXT_SORTS = Object.freeze(["s.name", "u.firstname"]);

const LIST_COLUMNS = `s.id, s.space_id, s.userid, s.name, s.suburb, s.state, s.postcode, s.hourrate, s.additional_price, s.no_of_dogs_allowed,
  s.maxdogs, s.timeperbooking, s.isactive, s.isdraft, s.avg_rating, s.total_review, s.createddate, s.live_date,
  ${HAS_CALENDAR} AS has_calendar, u.firstname AS host_firstname, u.lastname AS host_masked_lastname, u.email AS host_masked_email, u.mobile AS host_masked_mobile`;

const { numberMatches, finishSearchPage, searchWords, wordGroups } = require("../../helpers/search.helper");

/* The eight fields a space is searched in; legacy space names use a binary collation, so each LIKE names a
   case-insensitive one. */
const SPACE_FIELDS = ["s.name", "s.suburb", "s.postcode", "s.state", "s.address", "s.streetName", "s.city", "u.firstname"];

/**
 * WHERE for the list from already-validated filters.
 * @returns {{where: string, replacements: object}}
 */
const buildWhere = (f) => {
  const where = ["s.is_deleted IS NULL"];
  const replacements = {};
  if (f.status && f.status.length) where.push(`(${f.status.map((k) => STATUS_SQL[k]).join(" OR ")})`);
  if (f.state_spellings && f.state_spellings.length) {
    where.push("LOWER(TRIM(s.state)) IN (:stateSpellings)");
    replacements.stateSpellings = f.state_spellings;
  }
  if (f.host_id) {
    where.push("s.userid = :hostId");
    replacements.hostId = f.host_id;
  }
  for (const [key, column] of [
    ["created", "s.createddate"],
    ["live", "s.live_date"],
  ]) {
    if (f[`${key}_from`]) {
      where.push(`${column} >= :${key}From`);
      replacements[`${key}From`] = f[`${key}_from`];
    }
    if (f[`${key}_to_exclusive`]) {
      where.push(`${column} < :${key}To`);
      replacements[`${key}To`] = f[`${key}_to_exclusive`];
    }
  }
  if (f.price_min !== undefined) {
    where.push("s.hourrate >= :priceMin");
    replacements.priceMin = f.price_min;
  }
  if (f.price_max !== undefined) {
    where.push("s.hourrate <= :priceMax");
    replacements.priceMax = f.price_max;
  }
  if (f.dogs_min !== undefined) {
    where.push("s.maxdogs >= :dogsMin");
    replacements.dogsMin = f.dogs_min;
  }
  if (f.rating_min !== undefined) {
    /* The list shows a rating only when the space has reviews (spaces.helper shapeRow), so the filter asks the same:
       a space with an average stored but no reviews shows "—" and must not match (filter audit, 18 Dec 2026). */
    where.push("s.total_review > 0 AND s.avg_rating >= :ratingMin");
    replacements.ratingMin = f.rating_min;
  }
  if (f.has_reviews === "1") where.push("s.total_review > 0");
  if (f.has_reviews === "0") where.push("(s.total_review = 0 OR s.total_review IS NULL)");

  /* Owner, 18 Dec 2026: every word must be found (AND), each anywhere in any of the eight fields (OR), so
     "Yard Bondi" finds Big Yard in Bondi; a number word is also a fragment of the space's id or number, and a word that
     names a host by real surname, email or mobile brings that host's spaces. */
  const words = Array.isArray(f.words) ? f.words : searchWords(f.search).map((text) => ({ text }));
  const found = wordGroups(words, (w) => [
    ...SPACE_FIELDS.map((column) => `${column} LIKE ${w.like} COLLATE utf8mb4_unicode_ci`),
    ...numberMatches(["s.id", "s.space_id"], w.num, w.like),
    ...(w.people ? [`s.userid IN (${w.people})`] : []),
  ]);
  if (found.sql) {
    where.push(found.sql);
    Object.assign(replacements, found.replacements);
  }
  return { where: where.join(" AND "), replacements };
};

const FROM = "FROM dtm_spaces s LEFT JOIN dtm_user u ON u.id = s.userid";
const SPACE_CLOCK_COLUMNS = "s.latitude, s.longitude, u.usertimezone AS hostUserTimeZone";

const queries = {
  async list(filters, { sort, order, limit, offset }) {
    const { where, replacements } = buildWhere(filters);
    const dir = order === "asc" ? "ASC" : "DESC";
    const column = SORTS[sort] || "s.id";
    /* Empty values go last whichever way it is sorted (a draft can have no name yet: '' counts as empty). */
    const nullsLast = NULLABLE_SORTS.includes(column) ? (TEXT_SORTS.includes(column) ? `(${column} IS NULL OR ${column} = ''), ` : `(${column} IS NULL), `) : "";
    const orderBy = column === "s.id" ? `s.id ${dir}` : `${nullsLast}${column} ${dir}, s.id ${dir}`;
    /* The host join is only needed by the count when the search reads the host's name. */
    const countFrom = filters.search ? FROM : "FROM dtm_spaces s";
    if (filters.search) {
      const rows = await select(`SELECT ${LIST_COLUMNS}, ${SPACE_CLOCK_COLUMNS} ${FROM} WHERE ${where} ORDER BY ${orderBy} LIMIT :limit OFFSET :offset`, { ...replacements, limit: limit + 1, offset });
      return finishSearchPage(rows, limit, offset, () => queries.count(filters));
    }
    const [rows, [count]] = await Promise.all([
      select(`SELECT ${LIST_COLUMNS}, ${SPACE_CLOCK_COLUMNS} ${FROM} WHERE ${where} ORDER BY ${orderBy} LIMIT :limit OFFSET :offset`, { ...replacements, limit, offset }),
      select(`SELECT COUNT(*) AS total ${countFrom} WHERE ${where}`, replacements),
    ]);
    return { rows, total: Number(count.total) };
  },

  async count(filters) {
    const { where, replacements } = buildWhere(filters);
    const [row] = await select(`SELECT COUNT(*) AS total ${filters.search ? FROM : "FROM dtm_spaces s"} WHERE ${where}`, replacements);
    return Number(row.total);
  },

  /** One export chunk, keyset on the id. */
  async exportChunk(filters, { afterId, ascending, limit }) {
    const { where, replacements } = buildWhere(filters);
    const keyset = afterId ? (ascending ? "AND s.id > :afterId" : "AND s.id < :afterId") : "";
    return select(
      `SELECT ${LIST_COLUMNS}, s.address, s.additionaldograte, s.spacesize, s.spacesizeunit ${FROM}
        WHERE ${where} ${keyset} ORDER BY s.id ${ascending ? "ASC" : "DESC"} LIMIT :limit`,
      { ...replacements, afterId, limit },
    );
  },

  async one(id) {
    const [row] = await select(
      `SELECT s.*, ST_X(s.location) AS location_x, ST_Y(s.location) AS location_y, ${HAS_CALENDAR} AS has_calendar, u.firstname AS host_firstname, u.lastname AS host_masked_lastname, u.email AS host_masked_email, u.mobile AS host_masked_mobile,
              u.account_type AS host_account_type, u.usertimezone AS hostUserTimeZone
         FROM dtm_spaces s LEFT JOIN dtm_user u ON u.id = s.userid
        WHERE s.id = :id`,
      { id },
    );
    if (row) delete row.location; // binary geometry; its x / y come separately
    return row || null;
  },

  async calendar(id) {
    return select("SELECT c.id, c.working_hours, c.special_date, c.special_working_hours, c.first_available_date, c.created_date FROM dtm_calender c WHERE c.space_id = :id ORDER BY c.id DESC LIMIT 5", { id });
  },

  /** Bookings of this space by status (index on space_id). */
  async bookingCounts(id) {
    return select("SELECT b.booking_status AS status, COUNT(*) AS n FROM dtm_booking b WHERE b.space_id = :id AND b.is_deleted = 0 GROUP BY b.booking_status", { id });
  },

  /** The small lookup table (activities, amenities, fencing...), kept for 10 minutes. */
  async lookups() {
    if (lookupCache.rows && Date.now() - lookupCache.at < 600000) return lookupCache.rows;
    const rows = await select("SELECT l.id, l.lookuptype, l.lookupvalue, l.image FROM dtm_lookup l");
    lookupCache = { rows, at: Date.now() };
    return rows;
  },
};
let lookupCache = { rows: null, at: 0 };

module.exports = { queries, SORTS, STATUS_SQL, HAS_CALENDAR, buildWhere };
