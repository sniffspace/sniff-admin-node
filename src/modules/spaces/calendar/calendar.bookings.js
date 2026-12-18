// A space's bookings for its calendar tab: upcoming or history, filtered and paged in SQL.
// Every query is answered from the (space_id, booking_date) index (idx_booking_space_date),
// read forwards for upcoming and backwards for history, so a space with thousands of
// bookings pages as fast as one with ten. "Upcoming" means from the SPACE'S own today.
const { sequelize } = require("../../../bootstrap/database");
const { identity } = require("../../../services/identity.service");
const { showsReal, listIdentity, listIdentityNotice } = require("../../../helpers/list-identity.helper");
const { numberMatches, cleanSearch, wordsWithPeople, wordGroups } = require("../../../helpers/search.helper");
const { resolveBookingTimeZoneOffsetMinutes, localDateKey } = require("./app/services/spaceTimezone.service");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const STATUS_LABEL = Object.freeze({ 1: "Upcoming", 3: "Cancelled", 4: "Completed" });

/**
 * The search part of a space's bookings (owner, 18 Dec 2026): every word must be found, each anywhere in the booking
 * number ("96B" finds 50096B) or the guest's first name, or in the guest's real surname, email or mobile through the
 * identity index (CHANGE-2831: searched with or without the access code); a number word is also the booking id.
 *
 * @param {string} search - The text typed.
 * @returns {Promise<{sql: string, params: object, notice: string|null}>} The condition ("" for no search), its values,
 *   and the notice when the identity index could not answer.
 */
const searchWhere = async (search) => {
  const { words, unavailable } = await wordsWithPeople(cleanSearch(search), (text) => identity.search(text, { names: true }));
  const found = wordGroups(words, (w) => [
    `b.booking_id LIKE ${w.like}`,
    `b.user_id IN (SELECT u.id FROM dtm_user u WHERE u.firstname LIKE ${w.like} COLLATE utf8mb4_unicode_ci)`,
    ...numberMatches(["b.id"], w.num, w.like),
    ...(w.people ? [`b.user_id IN (${w.people})`] : []),
  ]);
  return { sql: found.sql, params: found.replacements, notice: unavailable ? "Search by email, mobile or surname is not available right now." : null };
};

const list = async (spaceId, q, revealed = false) => {
  const [[s]] = await sequelize.query("SELECT id, state, latitude, longitude, is_deleted FROM dtm_spaces WHERE id = :id", { replacements: { id: spaceId } });
  if (!s || s.is_deleted) return fail(404, "not_found", "That space does not exist.");
  const today = localDateKey(resolveBookingTimeZoneOffsetMinutes({ state: s.state, latitude: s.latitude, longitude: s.longitude }, new Date()).offsetMinutes);

  const where = ["b.space_id = :spaceId"];
  const params = { spaceId, today };
  if (q.when === "upcoming") where.push("b.booking_date >= :today");
  if (q.when === "past") where.push("b.booking_date < :today");
  if (q.from) {
    where.push("b.booking_date >= :from");
    params.from = q.from;
  }
  if (q.to) {
    where.push("b.booking_date <= :to");
    params.to = q.to;
  }
  if (q.status && q.status.length) {
    where.push("b.booking_status IN (:statuses)");
    params.statuses = q.status.map(String); // ENUM: matched by VALUE as text, never by index
  }
  const found = await searchWhere(q.search);
  if (found.sql) {
    where.push(found.sql);
    Object.assign(params, found.params);
  }
  const sql = where.join(" AND ");
  const dir = q.when === "upcoming" ? "ASC" : "DESC";
  const [[{ n }]] = await sequelize.query(`SELECT /*+ MAX_EXECUTION_TIME(8000) */ COUNT(*) AS n FROM dtm_booking b WHERE ${sql}`, { replacements: params });
  const [rows] = await sequelize.query(
    `SELECT /*+ MAX_EXECUTION_TIME(8000) */ b.id, b.booking_id, DATE_FORMAT(b.booking_date, '%Y-%m-%d') AS booking_date, b.checkin_time, b.checkout_time, b.booking_status, b.user_id,
            (SELECT u.firstname FROM dtm_user u WHERE u.id = b.user_id) AS guest_firstname,
            (SELECT u.lastname FROM dtm_user u WHERE u.id = b.user_id) AS guest_masked_lastname
     FROM dtm_booking b WHERE ${sql}
     ORDER BY b.booking_date ${dir}, b.id ${dir}
     LIMIT :limit OFFSET :offset`,
    { replacements: { ...params, limit: q.per_page, offset: (q.page - 1) * q.per_page } },
  );
  /* The numbers on the Upcoming / History switch (same index). */
  const [[sides]] = await sequelize.query(
    "SELECT SUM(b.booking_date >= :today) AS upcoming, SUM(b.booking_date < :today) AS past FROM dtm_booking b WHERE b.space_id = :spaceId",
    { replacements: { spaceId, today } },
  );
  /* After the access code the guests' surnames are read as a list's are (identity.forList, owner 4 Dec 2026); one
     still being read keeps the masked copy for that moment. */
  const lookup = revealed ? await identity.forList(rows.map((r) => r.user_id).filter(Boolean)) : null;
  return ok("Bookings", "space_bookings", {
    rows: rows.map((r) => {
      const shown = showsReal(revealed, lookup, r.user_id);
      const real = shown ? lookup.byId.get(Number(r.user_id)) : null;
      return {
        id: Number(r.id),
        booking_id: r.booking_id,
        booking_date: r.booking_date,
        checkin_time: r.checkin_time || "",
        checkout_time: r.checkout_time || "",
        status: String(r.booking_status),
        status_label: STATUS_LABEL[String(r.booking_status)] || `Status ${r.booking_status}`,
        guest: r.user_id ? { id: Number(r.user_id), name: [r.guest_firstname, shown ? real && real.lastname : r.guest_masked_lastname].filter(Boolean).join(" ") || `Customer ${r.user_id}` } : null,
      };
    }),
    total: Number(n),
    page: q.page,
    per_page: q.per_page,
    total_pages: Math.max(1, Math.ceil(Number(n) / q.per_page)),
    sides: { upcoming: Number(sides.upcoming || 0), past: Number(sides.past || 0), all: Number(sides.upcoming || 0) + Number(sides.past || 0) },
    today,
    ...listIdentity(revealed, lookup),
    notice: [found.notice, rows.length ? listIdentityNotice(revealed, lookup) : null].filter(Boolean).join(" ") || null,
  });
};

/** Bookings per day for one month (the month view): one grouped read on the (space_id, booking_date) index. */
const month = async (spaceId, monthKey, verifiedSpace = false) => {
  if (!verifiedSpace) {
  const [[s]] = await sequelize.query("SELECT id, is_deleted FROM dtm_spaces WHERE id = :id", { replacements: { id: spaceId } });
  if (!s || s.is_deleted) return fail(404, "not_found", "That space does not exist.");
  }
  const [y, m] = monthKey.split("-").map(Number);
  const from = `${monthKey}-01`;
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
  const [rows] = await sequelize.query(
    `SELECT /*+ MAX_EXECUTION_TIME(8000) */ DATE_FORMAT(b.booking_date, '%Y-%m-%d') AS d,
            SUM(b.booking_status = '1') AS upcoming, SUM(b.booking_status = '4') AS completed, SUM(b.booking_status = '3') AS cancelled
     FROM dtm_booking b
     WHERE b.space_id = :spaceId AND b.booking_date >= :from AND b.booking_date < :next
     GROUP BY d ORDER BY d`,
    { replacements: { spaceId, from, next } },
  );
  return ok("Month", "space_month", {
    month: monthKey,
    days: rows.map((r) => ({ date: r.d, upcoming: Number(r.upcoming || 0), completed: Number(r.completed || 0), cancelled: Number(r.cancelled || 0) })),
  });
};

module.exports = { list, month, searchWhere };
