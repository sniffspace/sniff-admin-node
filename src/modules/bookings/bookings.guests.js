// The guest booking list (myAdmin's guest_booking_list, owner 30 Nov 2026): every guest who holds
// a booking, with how many. Read-only. Names are the masked copies until the access code, and the real surname
// after it, until the window ends (owner, 4 Dec 2026), read as a list's are (identity.forList).
//
// Written for a table of a million bookings: the default view groups the bookings on their own
// (an index-only pass over user_id), cuts that to one page, and only then joins those few users.
// Sorting by name or joined date pages the users first and counts bookings for the rows shown.
const { sequelize } = require("../../bootstrap/database");
const { positiveInt } = require("../../config/env");
const { prepare } = require("./bookings.queries");
const { identity } = require("../../services/identity.service");
const { searchWords, wordGroups } = require("../../helpers/search.helper");
const { showsReal, isPending, listIdentity, listIdentityNotice } = require("../../helpers/list-identity.helper");

const SORTS = Object.freeze({ total_bookings: "total_booking", firstname: "firstname", joined: "created_date" });
const USER_COLUMNS = "u.id, u.firstname, u.lastname AS masked_lastname, u.accountid, u.state, u.postcode, u.created_date";

const hint = () => `/*+ MAX_EXECUTION_TIME(${positiveInt(process.env.LIST_QUERY_TIMEOUT_MS, 8000)}) */`;
const select = async (sql, replacements) => {
  const [rows] = await sequelize.query(sql.replace("SELECT", `SELECT ${hint()}`), { replacements });
  return rows;
};

/** A wall-clock date as stored ("2025-03-04 10:00:00"), whatever type the driver hands back. */
const stamp = (value) => {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 19).replace("T", " ");
  return String(value).slice(0, 19);
};

/**
 * One guest as a row: the real surname once read in this access window, the masked copy until then.
 *
 * @param {object} r - The user row with its booking count.
 * @param {object|null} [lookup=null] - identity.forList's answer for the page; null while masked.
 * @param {boolean} [revealed=false] - The session has entered its access code.
 * @returns {object} The row the screen shows.
 */
const shape = (r, lookup = null, revealed = false) => ({
  id: Number(r.id),
  firstname: String(r.firstname || "").trim(),
  lastname: showsReal(revealed, lookup, r.id) ? String(lookup.byId.get(Number(r.id))?.lastname || "").trim() : String(r.masked_lastname || "").trim(),
  identity: showsReal(revealed, lookup, r.id) ? (lookup.byId.has(Number(r.id)) ? "ok" : "missing") : isPending(revealed, lookup, r.id) ? "pending" : "masked",
  account_no: r.accountid === null || r.accountid === undefined ? "" : String(r.accountid),
  state: String(r.state || "").trim(),
  postcode: String(r.postcode || "").trim(),
  joined: stamp(r.created_date),
  total_bookings: Number(r.total_booking || 0),
});

/**
 * One page of guests with their booking counts.
 *
 * @param {{search?: string}} filters - The typed search, already validated.
 * @param {{sort: string, order: string, limit: number, offset: number, page: number, perPage: number}} paging - From parseListQuery.
 * @param {boolean} [revealed=false] - The session has entered its access code.
 * @returns {Promise<{rows: object[], total: number, page: number, perPage: number, identity_revealed: boolean, identity_pending: number, notice: string|null}>}
 *   The page and the number of guests matched.
 */
async function list(filters, paging, revealed = false) {
  const { deleted_ids: deleted } = await prepare({});
  const replacements = { limit: paging.limit, offset: paging.offset };
  /* b.user_id > 0 keeps the read on the user_id index; deleted bookings leave by primary key. */
  let booked = "b.user_id > 0";
  let mine = "b.user_id = u.id";
  if (deleted.length) {
    booked += " AND b.id NOT IN (:deleted)";
    mine += " AND b.id NOT IN (:deleted)";
    replacements.deleted = deleted;
  }

  /* Every word must be found (owner, 18 Dec 2026), each anywhere in the first name; a number is also found
     anywhere inside the customer ID and the account number (owner, 30 Nov 2026: typing 1320 must find 990001320),
     the same "contains" match as the name. */
  const found = wordGroups(searchWords(filters.search).map((text) => ({ text })), (w) => [
    `u.firstname LIKE ${w.like}`,
    ...(/^\d{1,20}$/.test(w.text) ? [`CAST(u.id AS CHAR) LIKE ${w.like}`, `CAST(u.accountid AS CHAR) LIKE ${w.like}`] : []),
  ]);
  /* The search condition, empty when nothing was typed. */
  const search = found.sql;
  const match = found.sql;
  Object.assign(replacements, found.replacements);
  /* wordGroups binds :num<i> for its own use; this list matches numbers "anywhere" instead, so it is not sent. */
  for (const key of Object.keys(replacements)) if (/^num\d+$/.test(key)) delete replacements[key];

  const dir = paging.order === "asc" ? "ASC" : "DESC";
  const column = SORTS[paging.sort] || SORTS.total_bookings;
  const countReplacements = { ...replacements };
  delete countReplacements.limit;
  delete countReplacements.offset;

  const countSql = search
    ? `SELECT COUNT(*) AS total FROM dtm_user u WHERE EXISTS (SELECT 1 FROM dtm_booking b WHERE ${mine}) AND ${match}`
    : `SELECT COUNT(DISTINCT b.user_id) AS total FROM dtm_booking b WHERE ${booked}`;

  let rowsSql;
  if (column === "total_booking" && !search) {
    rowsSql = `SELECT ${USER_COLUMNS}, g.total_booking
      FROM (SELECT b.user_id, COUNT(*) AS total_booking FROM dtm_booking b WHERE ${booked} GROUP BY b.user_id ORDER BY total_booking ${dir}, b.user_id DESC LIMIT :limit OFFSET :offset) g
      JOIN dtm_user u ON u.id = g.user_id ORDER BY g.total_booking ${dir}, u.id DESC`;
  } else if (column === "total_booking") {
    rowsSql = `SELECT ${USER_COLUMNS}, COUNT(b.id) AS total_booking
      FROM dtm_user u JOIN dtm_booking b ON ${mine} WHERE ${match} GROUP BY u.id ORDER BY total_booking ${dir}, u.id DESC LIMIT :limit OFFSET :offset`;
  } else {
    rowsSql = `SELECT p.*, (SELECT COUNT(*) FROM dtm_booking b WHERE ${mine.replace("u.id", "p.id")}) AS total_booking
      FROM (SELECT ${USER_COLUMNS} FROM dtm_user u WHERE EXISTS (SELECT 1 FROM dtm_booking b WHERE ${mine})${match ? ` AND ${match}` : ""} ORDER BY u.${column} ${dir}, u.id DESC LIMIT :limit OFFSET :offset) p
      ORDER BY p.${column} ${dir}, p.id DESC`;
  }

  const [[count], rows] = await Promise.all([select(countSql, countReplacements), select(rowsSql, replacements)]);
  const lookup = revealed ? await identity.forList(rows.map((r) => r.id)) : null;
  return {
    rows: rows.map((r) => shape(r, lookup, revealed)), total: Number(count?.total || 0), page: paging.page, perPage: paging.perPage,
    ...listIdentity(revealed, lookup), notice: rows.length ? listIdentityNotice(revealed, lookup) : null,
  };
}

module.exports = { list, SORTS };
