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
const { searchWords, wordGroups } = require('../../helpers/search.helper');
const { customerRollIds, customerSql, notDeletedSql } = require("../../helpers/customer-rule.helper");
const { monthWindow } = require('../finance/finance.helper');
const ssBank = require('../finance/finance.ss-bank');
const providerSync = require('../finance/finance.provider-sync');

const timeoutMs = () => positiveInt(process.env.DASHBOARD_QUERY_TIMEOUT_MS, 8000);
const hint = () => `/*+ MAX_EXECUTION_TIME(${timeoutMs()}) */`;

const select = async (sql, replacements = {}) => {
  const [rows] = await sequelize.query(sql.replace("SELECT", `SELECT ${hint()}`), { replacements });
  return rows;
};
const n = (value) => (value === null || value === undefined ? 0 : Number(value));
const PROCESSING = 'COALESCE(SUM(ROUND(COALESCE(b.service_fee, 0) * 100)), 0) AS processing_cents';

/**
 * Returns extra revenue columns only for a finance reader's current period.
 *
 * @param {boolean} enabled - Whether the caller may see the revenue breakdown.
 * @param {boolean} available - Whether the settlement fields have been installed.
 * @returns {string} A fixed projection with no user-supplied fragments.
 */
function revenueColumns(enabled, available) {
  if (!enabled) return '';
  const fees = available ? `,
    COUNT(CASE WHEN b.payment_method = '1' AND ${providerSync.SYNCED_SQL} THEN 1 END) AS matched_cards,
    COUNT(CASE WHEN b.payment_method = '0' AND ${providerSync.SYNCED_SQL} THEN 1 END) AS matched_paypal,
    SUM(CASE WHEN b.payment_method = '1' THEN b.ss_fee_cents ELSE 0 END) AS stripe_fees,
    SUM(CASE WHEN b.payment_method = '0' THEN b.ss_fee_cents ELSE 0 END) AS paypal_fees` : '';
  return `, ${PROCESSING},
    COALESCE(SUM(${ssBank.HOST_CENTS_SQL}), 0) AS host_cents,
    COUNT(CASE WHEN b.payment_method = '1' THEN 1 END) AS cards,
    COUNT(CASE WHEN b.payment_method = '0' THEN 1 END) AS paypal,
    COUNT(CASE WHEN b.payment_method IS NULL OR b.payment_method NOT IN ('0','1','2','3') THEN 1 END) AS unknown_method${fees}`;
}

/**
 * Keeps fees unknown when a gateway payment lacks a stored settlement amount.
 *
 * @param {object} row - The one completed-booking aggregate for the period.
 * @returns {object} Earnings and any provable gateway costs in whole cents.
 */
function revenue(row) {
  const stripe = n(row.unknown_method) || n(row.cards) !== n(row.matched_cards) ? null : n(row.stripe_fees);
  const paypal = n(row.unknown_method) || n(row.paypal) !== n(row.matched_paypal) ? null : n(row.paypal_fees);
  return {
    host_cents: n(row.host_cents), processing_cents: n(row.processing_cents),
    stripe_cents: stripe, paypal_cents: paypal,
    net_cents: stripe === null || paypal === null ? null : n(row.commission_cents) + n(row.processing_cents) - stripe - paypal,
  };
}

const OPEN_WEEKDAY = "(s.sunday='1' OR s.monday='1' OR s.tuesday='1' OR s.wednesday='1' OR s.thursday='1' OR s.friday='1' OR s.saturday='1')";

/** `AND LOWER(TRIM(s.state)) IN (...)` for a state filter (all stored spellings), or nothing. */
const stateClause = (stateSpellings, alias = "s") =>
  stateSpellings && stateSpellings.length ? ` AND LOWER(TRIM(${alias}.state)) IN (:stateSpellings)` : "";

/** A booking count on one status and a date range, through the (status, date) index. */
const bookingCount = async ({ status, from = null, to = null, stateSpellings }) => {
  const where = ["b.booking_status = :status", "COALESCE(b.is_deleted, 0) = 0"];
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
  async customers({ from, to, previousTo }) {
    const who = customerSql("u", await customerRollIds());
    const compare = previousTo ? ', SUM(u.created_date < :to) AS registered, SUM(u.created_date < :previousTo) AS previous' : '';
    const [row] = await select(
      `SELECT COUNT(*) AS total,
              SUM(u.mobileverification='1' AND u.emailverification='1' AND u.idverification='1' AND u.isgreenidverified='1') AS verified,
              SUM(u.created_date >= :from AND u.created_date < :to) AS joined_in_period${compare}
         FROM dtm_user u
        WHERE ${who.sql} AND ${notDeletedSql("u")}`,
      { from, to, previousTo, ...who.replacements },
    );
    const total = n(row.total);
    const verified = n(row.verified);
    return { total, verified, unverified: total - verified, joined_in_period: n(row.joined_in_period),
      ...(previousTo ? { registered: n(row.registered), previous: n(row.previous) } : {}) };
  },

  async dogs({ today, monthEnd, suspendFrom, suspendTo, from, to }) {
    const due = suspendFrom ? `, SUM((d.suspend IS NULL OR d.suspend <> '1')
      AND d.vaccinationdate >= :suspendFrom AND d.vaccinationdate < :suspendTo) AS suspension_due` : '';
    const added = from ? ', SUM(d.createddate >= :from AND d.createddate < :to) AS added_in_period' : '';
    const [row] = await select(
      `SELECT COUNT(*) AS total,
              SUM(d.isactive = 1 AND d.suspend = '0') AS active,
              SUM(d.suspend = '1') AS suspended,
              SUM(d.isactive = 0 AND d.suspend = '0') AS inactive,
              SUM(d.vaccinationdate BETWEEN :today AND :monthEnd) AS vaccination_due${due}${added}
         FROM dtm_dogs d
         JOIN dtm_user u ON u.id = d.userid AND ${notDeletedSql("u")}
        WHERE d.draft = 0`,
      { today, monthEnd, suspendFrom, suspendTo, from, to },
    );
    return { total: n(row.total), active: n(row.active), suspended: n(row.suspended), inactive: n(row.inactive),
      vaccination_due: n(row.vaccination_due), ...(suspendFrom ? { suspension_due: n(row.suspension_due) } : {}),
      ...(from ? { added_in_period: n(row.added_in_period) } : {}) };
  },

  async spaces({ stateSpellings, from, to }) {
    const added = from ? ',\n              SUM(s.createddate >= :from AND s.createddate < :to) AS added_in_period' : '';
    const [row] = await select(
      `SELECT COUNT(*) AS total,
              SUM(s.isactive = 1 AND s.isdraft = 0 AND ${OPEN_WEEKDAY}
                  AND EXISTS (SELECT 1 FROM dtm_calender c WHERE c.space_id = s.id)) AS live,
              SUM(s.isdraft = 1) AS drafts${added}
         FROM dtm_spaces s
        WHERE s.is_deleted IS NULL${stateClause(stateSpellings)}`,
      { stateSpellings, from, to },
    );
    const total = n(row.total);
    const live = n(row.live);
    return { total, live, not_live: total - live, drafts: n(row.drafts), ...(from ? { added_in_period: n(row.added_in_period) } : {}) };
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
                WHERE b.booking_status = '4' AND COALESCE(b.is_deleted, 0) = 0 AND b.space_id > 0
                  AND b.booking_date >= :from AND b.booking_date < :to${stateClause(stateSpellings)}
                GROUP BY b.space_id ORDER BY visits DESC, b.space_id LIMIT 5) grouped
         LEFT JOIN dtm_spaces s ON s.id = grouped.space_id
        ORDER BY grouped.visits DESC, grouped.space_id`,
      { from, to, stateSpellings },
    );
    return rows.map(row => ({ id: Number(row.space_id), label: row.name || 'Space #' + row.space_id, count: Number(row.visits) }));
  },

  /** Counts current listings in each locality for the dashboard's suburb overview. */
  async activityByPlace({ stateSpellings }) {
    return select(`SELECT s.suburb, s.state, s.postcode, COUNT(*) AS spaces FROM dtm_spaces s
      WHERE s.is_deleted IS NULL${stateClause(stateSpellings)} GROUP BY s.suburb, s.state, s.postcode`, { stateSpellings });
  },

  /** Looks up public locality coordinates in one indexed read for the postcodes in the result. */
  async postcodes(codes, suburbs = []) {
    if (!codes.length && !suburbs.length) return [];
    const predicates = [];
    if (codes.length) predicates.push('postcode IN (:codes)');
    if (suburbs.length) predicates.push('location IN (:suburbs)');
    return select(`SELECT id, postcode, location, state, latitude, longitude FROM dtm_postcode
                    WHERE ${predicates.join(' OR ')} ORDER BY id`, { codes, suburbs });
  },

  /** Completed-booking money between two calendar days [from, to). */
  async money({ from, to, stateSpellings, includeFlow }) {
    const available = includeFlow && await providerSync.availability();
    const join = stateSpellings && stateSpellings.length ? " JOIN dtm_spaces s ON s.id = b.space_id" : "";
    const [row] = await select(
      `SELECT COUNT(*) AS bookings,
              ROUND(COALESCE(SUM(b.sniffspace_fee), 0) * 100) AS commission_cents,
              ROUND(COALESCE(SUM(COALESCE(b.total_price, 0) - COALESCE(b.service_fee, 0)), 0) * 100) AS sales_cents${revenueColumns(includeFlow, available)}
         FROM dtm_booking b FORCE INDEX (idx_booking_status_date)${join}
        WHERE b.booking_status = '4' AND COALESCE(b.is_deleted, 0) = 0 AND b.booking_date >= :from AND b.booking_date < :to${stateClause(stateSpellings)}`,
      { from, to, stateSpellings },
    );
    return { bookings: n(row.bookings), commission_cents: n(row.commission_cents), sales_cents: n(row.sales_cents),
      ...(includeFlow ? { flow: revenue(row) } : {}) };
  },

  /**
   * Reads the completed-booking income of a date range, one row per month or per day.
   *
   * @param {object} scope - Calendar days [from, to), the state's stored spellings, and the wanted detail.
   * @returns {Promise<object[]>} Only the months or days that have bookings; the caller fills the gaps.
   */
  async incomeByMonth({ from, to, stateSpellings, overview, daily }) {
    const join = stateSpellings && stateSpellings.length ? " JOIN dtm_spaces s ON s.id = b.space_id" : "";
    return select(
      `SELECT YEAR(b.booking_date) AS year, MONTH(b.booking_date) AS month,${daily ? ' DAY(b.booking_date) AS day,' : ''}
              COUNT(*) AS bookings,
              ROUND(COALESCE(SUM(b.sniffspace_fee), 0) * 100) AS commission_cents,
              ROUND(COALESCE(SUM(COALESCE(b.total_price, 0) - COALESCE(b.service_fee, 0)), 0) * 100) AS sales_cents${overview ? ', ' + PROCESSING : ''}
         FROM dtm_booking b FORCE INDEX (idx_booking_status_date)${join}
        WHERE b.booking_status = '4' AND COALESCE(b.is_deleted, 0) = 0 AND b.booking_date >= :from AND b.booking_date < :to${stateClause(stateSpellings)}
        GROUP BY YEAR(b.booking_date), MONTH(b.booking_date)${daily ? ', DAY(b.booking_date)' : ''}`,
      { from, to, stateSpellings },
    );
  },

  /** First and last year with a completed booking - two index reads, not a scan. Zero dates ('0000-00-00',
   *  present on live) are skipped, or the year selector would start at year 0. */
  async incomeYears() {
    const [first] = await select(
      "SELECT YEAR(b.booking_date) AS y FROM dtm_booking b FORCE INDEX (idx_booking_status_date) WHERE b.booking_status = '4' AND COALESCE(b.is_deleted, 0) = 0 AND b.booking_date >= '2000-01-01' ORDER BY b.booking_status, b.booking_date ASC LIMIT 1",
    );
    const [last] = await select(
      "SELECT YEAR(b.booking_date) AS y FROM dtm_booking b FORCE INDEX (idx_booking_status_date) WHERE b.booking_status = '4' AND COALESCE(b.is_deleted, 0) = 0 AND b.booking_date >= '2000-01-01' ORDER BY b.booking_status DESC, b.booking_date DESC LIMIT 1",
    );
    return { first: first ? n(first.y) : null, last: last ? n(last.y) : null };
  },
};

/**
 * Reads the national balance and movements from the same ledger as SS Bank.
 *
 * @param {object} dates - Inclusive Sydney start and end dates.
 * @param {string} today - The same Sydney day used by the dashboard cache.
 * @returns {Promise<object>} The four bank figures in cents.
 */
queries.bank = (dates, today) => ssBank.summary(dates, today);

/**
 * Counts positive unpaid host balances without a default withdrawal method.
 *
 * @param {string} today - The current Sydney day, independent of historical filters.
 * @returns {Promise<number>} The number of affected hosts in the current payout month.
 */
queries.missingBankHosts = async today => {
  // Finance imports calendar helpers from this module, so resolve its predicates after startup.
  const { IN_MONTH, BOOKING_ROW } = require('../finance/finance.payouts');
  const { start, next, startUtc, nextUtc } = monthWindow(Number(today.slice(5, 7)), Number(today.slice(0, 4)));
  const [row] = await select(
    `SELECT COUNT(*) AS missing FROM (
       SELECT t.userid FROM dtm_transaction t
        WHERE t.is_paid = '0' AND ${BOOKING_ROW} AND ${IN_MONTH}
        GROUP BY t.userid
       HAVING SUM(CASE WHEN t.type = 'c' THEN t.amount ELSE -t.amount END) > 0
     ) unpaid WHERE NOT EXISTS (
       SELECT 1 FROM dtm_customer_withdraw_methods w WHERE w.userid = unpaid.userid AND w.is_default = '1'
     )`, { start, next, startUtc, nextUtc });
  return n(row.missing);
};

/**
 * Reads only public booking fields, ordered by creation within the visit-date selection.
 *
 * @param {object} filters - The date range and accepted spellings for the selected state.
 * @returns {Promise<object[]>} At most five bookings, with row ID breaking creation-time ties.
 */
queries.recentBookings = async ({ from, to, stateSpellings }) => select(
  `SELECT b.id, b.booking_id, b.space_id, COALESCE(NULLIF(b.space_name, ''), s.name) AS space, s.state,
          GREATEST(0, ROUND(COALESCE(b.total_price, 0) * 100) - ROUND(COALESCE(b.discountamout, 0) * 100)) AS amount_cents,
          b.payment_method, b.booking_status
     FROM dtm_booking b FORCE INDEX (idx_booking_status_date) LEFT JOIN dtm_spaces s ON s.id = b.space_id
    WHERE b.booking_status IN ('1', '3', '4') AND COALESCE(b.is_deleted, 0) = 0
      AND b.booking_date >= :from AND b.booking_date < :to${stateClause(stateSpellings)}
    ORDER BY b.booking_created_dt DESC, b.id DESC LIMIT 5`, { from, to, stateSpellings });

/**
 * Matches names, localities, postcodes and public space references: every word typed must be found, each in any
 * of them, anywhere inside, in any order (owner, 18 Dec 2026).
 *
 * @param {string} search - The search text.
 * @returns {{sql: string, replacements: object}} The optional SQL predicate and its bound words.
 */
function mapSearch(search) {
  const found = wordGroups(searchWords(search).map((text) => ({ text })), (w) => [
    ...['s.name', 's.suburb', 's.state', 's.postcode'].map((column) => `${column} LIKE ${w.like} COLLATE utf8mb4_unicode_ci`),
    `s.space_id LIKE ${w.like}`, ...(w.num ? [`CAST(s.id AS CHAR) LIKE ${w.like}`] : [])]);
  return { sql: found.sql ? ` AND ${found.sql}` : '', replacements: found.replacements };
}

/**
 * Reads the saved coordinates of each matching listing.
 *
 * @param {object} options - The selected state spellings and optional search text.
 * @returns {Promise<object[]>} One row per space, including spaces without a location.
 */
queries.mapSites = async ({ stateSpellings, search }) => {
  const typed = mapSearch(search);
  return select(
    `SELECT s.id AS site_id, s.name, s.suburb, s.state, s.postcode, s.latitude, s.longitude, 1 AS count
       FROM dtm_spaces s WHERE s.is_deleted IS NULL${stateClause(stateSpellings)}${typed.sql} ORDER BY s.id`,
    { stateSpellings, ...typed.replacements },
  );
};

/**
 * Counts and pages listings in the selected state, search and location.
 *
 * @param {object} options - Validated filters, authorised address access and pagination.
 * @returns {Promise<object>} The exact total, effective page and its records.
 */
queries.mapRecords = async ({ stateSpellings, ids, unlocated, search, revealed, page, perPage }) => {
  const typed = mapSearch(search);
  const params = { stateSpellings, ids, ...typed.replacements };
  const where = ['s.is_deleted IS NULL'];
  if (ids) where.push('s.id IN (:ids)');
  if (unlocated) where.push('(s.latitude IS NULL OR s.longitude IS NULL OR s.latitude=0 OR s.longitude=0 OR ABS(s.latitude)>90 OR ABS(s.longitude)>180)');
  const filtered = ' FROM dtm_spaces s WHERE ' + where.join(' AND ') + stateClause(stateSpellings) + typed.sql;
  const [{ total }] = await select('SELECT COUNT(*) AS total' + filtered, params);
  const effective = Math.min(page, Math.max(1, Math.ceil(Number(total) / perPage)));
  if (!Number(total)) return { rows: [], total: 0, page: effective };
  const address = revealed ? 's.address AS street,s.flatNumber,s.streetNumber,s.streetName,s.streetType' : 'NULL AS street';
  const rows = await select(`SELECT s.id AS record_id,s.space_id AS reference,s.isdraft,s.isactive,s.id AS site_id,
    s.name,s.suburb,s.state,s.postcode,${address}${filtered} ORDER BY s.id DESC LIMIT :limit OFFSET :offset`,
  { ...params, limit: perPage, offset: (effective - 1) * perPage });
  return { rows, total: Number(total), page: effective };
};

module.exports = queries;
