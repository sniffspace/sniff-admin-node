// The dashboard's SQL - every number in one place, read-only.
//
// Built for very large tables WITHOUT any schema change (owner rule: no new
// index, table or column):
//   - every booking / money number is its own range read on the existing
//     idx_booking_status_date (booking_status, booking_date) - never a scan of
//     the whole table. The year chart FORCEs that index: on the live copy the
//     optimiser otherwise chose a full scan (EXPLAIN 2026-10-24: type ALL);
//   - every statement carries MAX_EXECUTION_TIME, so a slow count stops instead
//     of holding a connection (MariaDB reads the hint as a comment);
//   - results are cached and single-flighted one level up (dashboard.helper.js),
//     so the number of admins looking does not multiply the load.
// Customer, dog and space counts read their (much smaller) tables once each; no
// index exists on those flags and none may be added.
//
// Definitions - the new system's concepts, applied the same way in every tile:
//   customer       the app's rule (helpers/customer-rule.helper): a 'front' role or no role at all,
//                  and not deleted (only an explicit is_deleted '1' is deleted)
//   verified       all four flags '1' (mobile, email, id, greenid) - the old admin's own rule
//   dog            dtm_dogs.draft = 0, owner exists and is not deleted
//   live space     isactive = 1, isdraft = 0, is_deleted IS NULL, a calendar row and at least
//                  one open weekday (the app's public-visibility + usable-calendar gates)
//   booking        is_deleted = 0; status 1 upcoming, 3 cancelled, 4 completed
//   money          completed bookings; commission = sniffspace_fee, sales = total_price - service_fee
//                  (the old admin's formula), summed in SQL and returned as integer cents
// Dates are calendar days: "today" is the site's day (Sydney); booking_date is the visit's own day.
const { sequelize } = require("../../bootstrap/database");
const { positiveInt } = require("../../config/env");
const { customerRollIds, customerSql, notDeletedSql } = require("../../helpers/customer-rule.helper");

const timeoutMs = () => positiveInt(process.env.DASHBOARD_QUERY_TIMEOUT_MS, 8000);
const hint = () => `/*+ MAX_EXECUTION_TIME(${timeoutMs()}) */`;

const select = async (sql, replacements = {}) => {
  const [rows] = await sequelize.query(sql.replace("SELECT", `SELECT ${hint()}`), { replacements });
  return rows;
};
const n = (value) => (value === null || value === undefined ? 0 : Number(value));

const OPEN_WEEKDAY = "(s.sunday='1' OR s.monday='1' OR s.tuesday='1' OR s.wednesday='1' OR s.thursday='1' OR s.friday='1' OR s.saturday='1')";

/** `AND LOWER(TRIM(s.state)) IN (...)` for a state filter (all stored spellings), or nothing. */
const stateClause = (stateSpellings, alias = "s") =>
  stateSpellings && stateSpellings.length ? ` AND LOWER(TRIM(${alias}.state)) IN (:stateSpellings)` : "";

/** A booking count on one status and a date range, through the (status, date) index. */
const bookingCount = async ({ status, from = null, to = null, stateSpellings }) => {
  const where = ["b.booking_status = :status", "b.is_deleted = 0"];
  if (from) where.push("b.booking_date >= :from");
  if (to) where.push("b.booking_date < :to");
  const join = stateSpellings && stateSpellings.length ? " JOIN dtm_spaces s ON s.id = b.space_id" : "";
  const [row] = await select(
    `SELECT COUNT(*) AS c FROM dtm_booking b FORCE INDEX (idx_booking_status_date)${join} WHERE ${where.join(" AND ")}${stateClause(stateSpellings)}`,
    { status, from, to, stateSpellings },
  );
  return n(row.c);
};

const queries = {
  async customers({ from, to }) {
    const who = customerSql("u", await customerRollIds());
    const [row] = await select(
      `SELECT COUNT(*) AS total,
              SUM(u.mobileverification='1' AND u.emailverification='1' AND u.idverification='1' AND u.isgreenidverified='1') AS verified,
              SUM(u.created_date >= :from AND u.created_date < :to) AS joined_in_period
         FROM dtm_user u
        WHERE ${who.sql} AND ${notDeletedSql("u")}`,
      { from, to, ...who.replacements },
    );
    const total = n(row.total);
    const verified = n(row.verified);
    return { total, verified, unverified: total - verified, joined_in_period: n(row.joined_in_period) };
  },

  async dogs({ today, monthEnd }) {
    const [row] = await select(
      `SELECT COUNT(*) AS total,
              SUM(d.isactive = 1 AND d.suspend = '0') AS active,
              SUM(d.suspend = '1') AS suspended,
              SUM(d.isactive = 0 AND d.suspend = '0') AS inactive,
              SUM(d.vaccinationdate BETWEEN :today AND :monthEnd) AS vaccination_due
         FROM dtm_dogs d
         JOIN dtm_user u ON u.id = d.userid AND ${notDeletedSql("u")}
        WHERE d.draft = 0`,
      { today, monthEnd },
    );
    return { total: n(row.total), active: n(row.active), suspended: n(row.suspended), inactive: n(row.inactive), vaccination_due: n(row.vaccination_due) };
  },

  async spaces({ stateSpellings }) {
    const [row] = await select(
      `SELECT COUNT(*) AS total,
              SUM(s.isactive = 1 AND s.isdraft = 0 AND ${OPEN_WEEKDAY}
                  AND EXISTS (SELECT 1 FROM dtm_calender c WHERE c.space_id = s.id)) AS live,
              SUM(s.isdraft = 1) AS drafts
         FROM dtm_spaces s
        WHERE s.is_deleted IS NULL${stateClause(stateSpellings)}`,
      { stateSpellings },
    );
    const total = n(row.total);
    const live = n(row.live);
    return { total, live, not_live: total - live, drafts: n(row.drafts) };
  },

  /** Four index-range counts, run together. */
  async bookings({ today, from, to, stateSpellings }) {
    const [upcoming, pastDateConfirmed, completed, cancelled, confirmedInPeriod] = await Promise.all([
      bookingCount({ status: "1", from: today, stateSpellings }),
      bookingCount({ status: "1", to: today, stateSpellings }),
      bookingCount({ status: "4", from, to, stateSpellings }),
      bookingCount({ status: "3", from, to, stateSpellings }),
      bookingCount({ status: "1", from, to, stateSpellings }),
    ]);
    return { upcoming, upcoming_in_period: confirmedInPeriod, past_date_confirmed: pastDateConfirmed, completed_in_period: completed, cancelled_in_period: cancelled };
  },

  /** Ranks spaces by completed visits within the selected visit-date range. */
  async topSpaces({ from, to, stateSpellings }) {
    const join = stateSpellings?.length ? " JOIN dtm_spaces s ON s.id = b.space_id" : "";
    const rows = await select(
      `SELECT grouped.space_id, COALESCE(NULLIF(s.name, ''), grouped.booked_name) AS name, grouped.visits
         FROM (SELECT b.space_id, MAX(NULLIF(b.space_name, '')) AS booked_name, COUNT(*) AS visits
                 FROM dtm_booking b FORCE INDEX (idx_booking_status_date)${join}
                WHERE b.booking_status = '4' AND b.is_deleted = 0 AND b.space_id > 0
                  AND b.booking_date >= :from AND b.booking_date < :to${stateClause(stateSpellings)}
                GROUP BY b.space_id ORDER BY visits DESC, b.space_id LIMIT 5) grouped
         LEFT JOIN dtm_spaces s ON s.id = grouped.space_id
        ORDER BY grouped.visits DESC, grouped.space_id`,
      { from, to, stateSpellings },
    );
    return rows.map(row => ({ id: Number(row.space_id), label: row.name || 'Space #' + row.space_id, count: Number(row.visits) }));
  },

  /** Completed-booking money between two calendar days [from, to). */
  async money({ from, to, stateSpellings }) {
    const join = stateSpellings && stateSpellings.length ? " JOIN dtm_spaces s ON s.id = b.space_id" : "";
    const [row] = await select(
      `SELECT COUNT(*) AS bookings,
              ROUND(COALESCE(SUM(b.sniffspace_fee), 0) * 100) AS commission_cents,
              ROUND(COALESCE(SUM(b.total_price) - SUM(b.service_fee), 0) * 100) AS sales_cents
         FROM dtm_booking b FORCE INDEX (idx_booking_status_date)${join}
        WHERE b.booking_status = '4' AND b.is_deleted = 0 AND b.booking_date >= :from AND b.booking_date < :to${stateClause(stateSpellings)}`,
      { from, to, stateSpellings },
    );
    return { bookings: n(row.bookings), commission_cents: n(row.commission_cents), sales_cents: n(row.sales_cents) };
  },

  /** One row per month of the year that has completed bookings (the caller fills the gaps). */
  async incomeByMonth({ from, to, stateSpellings }) {
    const join = stateSpellings && stateSpellings.length ? " JOIN dtm_spaces s ON s.id = b.space_id" : "";
    return select(
      `SELECT MONTH(b.booking_date) AS month,
              COUNT(*) AS bookings,
              ROUND(COALESCE(SUM(b.sniffspace_fee), 0) * 100) AS commission_cents,
              ROUND(COALESCE(SUM(b.total_price) - SUM(b.service_fee), 0) * 100) AS sales_cents
         FROM dtm_booking b FORCE INDEX (idx_booking_status_date)${join}
        WHERE b.booking_status = '4' AND b.is_deleted = 0 AND b.booking_date >= :from AND b.booking_date < :to${stateClause(stateSpellings)}
        GROUP BY MONTH(b.booking_date)`,
      { from, to, stateSpellings },
    );
  },

  /** First and last year with a completed booking - two index reads, not a scan. Zero dates ('0000-00-00',
   *  present on live) are skipped, or the year selector would start at year 0. */
  async incomeYears() {
    const [first] = await select(
      "SELECT YEAR(b.booking_date) AS y FROM dtm_booking b FORCE INDEX (idx_booking_status_date) WHERE b.booking_status = '4' AND b.booking_date >= '2000-01-01' ORDER BY b.booking_status, b.booking_date ASC LIMIT 1",
    );
    const [last] = await select(
      "SELECT YEAR(b.booking_date) AS y FROM dtm_booking b FORCE INDEX (idx_booking_status_date) WHERE b.booking_status = '4' AND b.booking_date >= '2000-01-01' ORDER BY b.booking_status DESC, b.booking_date DESC LIMIT 1",
    );
    return { first: first ? n(first.y) : null, last: last ? n(last.y) : null };
  },
};

module.exports = queries;
