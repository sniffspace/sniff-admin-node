const { anywhere } = require("../../helpers/search.helper");
const { sequelize } = require("../../bootstrap/database");
const { addDays } = require("../dashboard/dashboard.helper");
const { select, boundedInt } = require("../logs/logs.queries");
const { SYNCED_SQL: SYNCED } = require("./finance.provider-sync");

const { SALES_CENTS_SQL, HOST_CENTS_SQL } = require("./finance.ss-bank");
const { siteNow } = require("../../helpers/clock.helper");
const BOOKING_STATES = Object.freeze({ upcoming: "1", cancelled: "3", completed: "4" });
const PROVIDER = "(CASE WHEN b.payment_method = '1' THEN 'stripe' ELSE 'paypal' END)";
const STATUS = `(CASE WHEN ${SYNCED} THEN 'synced'
  WHEN b.ss_sync_status IN ('pending','retry','skipped') THEN b.ss_sync_status ELSE 'review' END)`;
const BOOKING = "ROUND(COALESCE(b.total_price, 0) * 100)";
const GUEST = `(CASE WHEN b.total_price >= 0 AND COALESCE(b.discountamout, 0) = 0 THEN ${BOOKING}
  ELSE GREATEST(0, ${BOOKING} - ROUND(COALESCE(b.discountamout, 0) * 100)) END)`;
const WALLET = "ROUND(COALESCE(b.paid_from_wallet, 0) * 100)";
const SORTS = Object.freeze({
  booking_cents: BOOKING,
  guest_cents: GUEST,
  id: "b.id",
  booking_id: "b.booking_id",
  booking_date: "b.booking_date",
  booking_state: "b.booking_status",
  provider: PROVIDER,
  paid_cents: `(CASE WHEN ${SYNCED} THEN b.ss_paid_cents END)`,
  fee_cents: `(CASE WHEN ${SYNCED} THEN b.ss_fee_cents END)`,
  net_cents: `(CASE WHEN ${SYNCED} THEN b.ss_net_cents END)`,
  sync_status: STATUS,
  sync_at: "b.ss_sync_at",
});

const MONEY_FILTERS = Object.freeze({ guest: GUEST, paid: "b.ss_paid_cents", fee: "b.ss_fee_cents", net: "b.ss_net_cents" });

// Only these JSON scalar paths leave MySQL. The service also checks each value against its allowlist.
const RESPONSE_FIELDS = ["code", "status", "http_status", "currency", "source"].map(field =>
  `JSON_UNQUOTE(JSON_EXTRACT(b.ss_response, '$.${field}')) AS response_${field}`).join(", ");

/**
 * Constructs one eligibility rule for the matching page and its full financial summary.
 *
 * @param {object} query - Validated provider, status, public reference and calendar days.
 * @param {object} params - Bound values shared by both reads in the same statement.
 * @returns {object} Shared source SQL and whether every match already passed receipt validation.
 */
function source(query, params) {
  const where = [
    "b.booking_status IN ('1','3','4')", "COALESCE(b.is_deleted, 0) = 0", "b.paid_from_other > 0",
  ];
  if (query.booking_state) {
    where.push("b.booking_status = :bookingState");
    params.bookingState = BOOKING_STATES[query.booking_state];
  }
  if (query.provider) {
    where.push("b.payment_method = :method");
    params.method = query.provider === "stripe" ? "1" : "0";
  } else {
    where.push("b.payment_method IN ('0','1')");
  }
  if (query.date_from) {
    where.push("b.booking_date >= :fromDate");
    params.fromDate = query.date_from;
  }
  if (query.date_to) {
    where.push("b.booking_date < :beforeDate");
    params.beforeDate = addDays(query.date_to, 1);
  }
  if (query.sync_status === "review") {
    where.push(`${STATUS} = 'review'`);
  } else if (query.sync_status) {
    where.push("b.ss_sync_status = :syncStatus");
    params.syncStatus = query.sync_status;
    if (query.sync_status === "synced") where.push(SYNCED);
  }
  let verifiedOnly = query.sync_status === "synced";
  for (const [key, column] of Object.entries(MONEY_FILTERS)) {
    for (const [bound, operator] of [["min", ">="], ["max", "<="]]) {
      const field = key + "_" + bound;
      if (query[field] == null) continue;
      if (key !== "guest") verifiedOnly = true;
      where.push(column + " " + operator + " :" + field);
      params[field] = Math.round(Number(query[field]) * 100);
    }
  }
  // A pending payment has no verified amount, including when the minimum is zero.
  if (verifiedOnly && query.sync_status !== "synced") where.push(SYNCED);
  let lookup = "";
  if (query.search) {
    params.reference = query.search.replace(/^#\s*/, "").toUpperCase();
    // A hash selects an exact reference. Plain fragments use one predicate so a visit matching
    // its own ID and its public code contributes to the report only once.
    if (!query.search.startsWith("#")) {
      params.referencePart = anywhere(params.reference);
      where.push(/^\d+$/.test(params.reference)
        ? "(b.booking_id LIKE :referencePart OR CAST(b.id AS CHAR) LIKE :referencePart)"
        : "b.booking_id LIKE :referencePart");
    } else if (/^\d+$/.test(params.reference) && Number(params.reference) <= 2147483647) {
      params.rowId = Number(params.reference);
      lookup = `JOIN (SELECT id FROM dtm_booking WHERE booking_id = :reference
                UNION SELECT id FROM dtm_booking WHERE id = :rowId) hits ON hits.id = b.id`;
    } else {
      where.push("b.booking_id = :reference");
    }
  }
  return { from: `FROM dtm_booking b ${lookup} WHERE ${where.join(" AND ")}`, verifiedOnly };
}

/**
 * Orders by the displayed field, then by the unique visit ID, leaving unavailable values last.
 *
 * @param {object} paging - Whitelisted sort key and direction.
 * @returns {string} The stable order for the page and the final projection.
 */
function orderBy({ sort, order }) {
  const column = SORTS[sort];
  const direction = order === "asc" ? "ASC" : "DESC";
  if (sort === "id") return `b.id ${direction}`;
  const nulls = direction === "ASC" && !["provider", "sync_status"].includes(sort) ? `(${column} IS NULL), ` : "";
  return `${nulls}${column} ${direction}, b.id ${direction}`;
}

/**
 * Reads one consistent snapshot, deferring the JSON projection until after the limited ID selection.
 *
 * @param {object} query - Validated filters.
 * @param {object} paging - Validated limit, offset and sort.
 * @param {boolean} visits - Whether booking details are authorised for this page.
 * @returns {Promise<object[]>} The aggregate and its optional page, including totals for out-of-range pages.
 */
async function readReport(query, paging, visits = false) {
  const replacements = { limit: paging.limit, offset: paging.offset };
  const { from, verifiedOnly } = source(query, replacements);
  const order = orderBy(paging);
  // Verified receipts enforce paid = fee + net. Summing net separately would check every row again.
  const totals = verifiedOnly
    ? "COUNT(*) AS synced, SUM(b.ss_paid_cents) AS total_paid, SUM(b.ss_fee_cents) AS total_fee"
    : query.sync_status
      ? "0 AS synced, 0 AS total_paid, 0 AS total_fee"
      : `SUM(CASE WHEN ${SYNCED} THEN 1 ELSE 0 END) AS synced,
        SUM(${SORTS.paid_cents}) AS total_paid, SUM(${SORTS.fee_cents}) AS total_fee`;
  // The filtered report and its page must observe the same snapshot during a sync.
  // Two gateway groups at most join to the already limited page of booking IDs.
  const complete = "b.booking_status = '4' AND b.booking_date >= '1000-01-01' AND b.booking_date < :throughDay";
  if (query.period) replacements.throughDay = addDays(siteNow().slice(0, 10), 1);
  const breakdown = query.period ? `,
      ${PROVIDER} AS gateway,
      SUM(CASE WHEN ${complete} THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN ${complete} THEN ${SALES_CENTS_SQL} ELSE 0 END) AS gross_cents,
      SUM(CASE WHEN ${complete} THEN ${HOST_CENTS_SQL} ELSE 0 END) AS host_cents,
      SUM(CASE WHEN ${complete} THEN ROUND(COALESCE(b.sniffspace_fee,0) * 100) ELSE 0 END) AS commission_cents,
      SUM(CASE WHEN ${complete} THEN ROUND(COALESCE(b.service_fee,0) * 100) ELSE 0 END) AS processing_cents,
      ${verifiedOnly ? "0" : `MAX(CASE WHEN ${SYNCED} THEN 0 WHEN b.ss_sync_status IN ('review','synced') THEN 3
               WHEN b.ss_sync_status = 'retry' THEN 2 WHEN b.ss_sync_status = 'skipped' THEN 1 ELSE 0 END)`} AS attention` : "";
  const columns = query.period ? "totals.gateway, totals.completed, totals.gross_cents, totals.host_cents, totals.commission_cents, totals.processing_cents, totals.attention," : "";
  // Personal details are read only for authorised, paginated IDs, never for the aggregate.
  const visitFields = visits ? `b.space_id, b.space_name, b.checkin_time, b.checkout_time, b.booking_time_zone,
      b.user_id, b.user_name, b.space_owner_id, b.space_owner_name, b.payment_method,
      b.user_email AS guest_masked_email, b.space_owner_email AS host_masked_email,
      (SELECT u.firstname FROM dtm_user u WHERE u.id = b.user_id) AS guest_firstname,
      (SELECT u.firstname FROM dtm_user u WHERE u.id = b.space_owner_id) AS host_firstname,
      (SELECT COUNT(*) FROM dtm_booking_dog d WHERE d.booking_id = b.id) AS dogs,` : "";
  const bookingTotals = query.amounts ? `, SUM(${BOOKING}) AS all_bookings,
      SUM(${GUEST}) AS all_guests, SUM(${WALLET}) AS all_wallet` : "";
  const bookingAmounts = query.amounts ? `totals.all_bookings, totals.all_guests, totals.all_wallet,
      ${BOOKING} AS booking_cents, ${GUEST} AS guest_cents, ${WALLET} AS wallet_cents,` : "";
  const body = `totals.total, totals.synced, totals.total_paid, totals.total_fee,
      (totals.total_paid - totals.total_fee) AS total_net, ${columns} ${bookingAmounts} ${visitFields}
      b.id, b.booking_id, b.booking_date, b.booking_status, ${PROVIDER} AS provider, ${STATUS} AS sync_status,
      ${SORTS.paid_cents} AS paid_cents, ${SORTS.fee_cents} AS fee_cents, ${SORTS.net_cents} AS net_cents,
      b.ss_sync_at AS sync_at, ${RESPONSE_FIELDS}
    FROM (
      SELECT COUNT(*) AS total, ${totals}${breakdown}${bookingTotals}
      ${from}${query.period ? " GROUP BY b.payment_method" : ""}
    ) totals
    LEFT JOIN (SELECT b.id ${from} ORDER BY ${order} LIMIT :limit OFFSET :offset) page_ids ON 1 = 1
    LEFT JOIN dtm_booking b ON b.id = page_ids.id
    ORDER BY ${order}`;
  const [rows] = await sequelize.query(select(body, boundedInt(process.env.LIST_QUERY_TIMEOUT_MS, 750, 750)), { replacements });
  return rows;
}

module.exports = { readReport, SORTS, BOOKING_STATES, MONEY_FILTERS };
