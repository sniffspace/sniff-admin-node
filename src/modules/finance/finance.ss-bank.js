const { sequelize } = require("../../bootstrap/database");
const { dayStartUtc, monthStartUtc, siteNow } = require("../../helpers/clock.helper");
const { positiveInt } = require("../../config/env");
const { CREDIT_SNIFFSPACE, creditForBooking, ok, fail } = require("./finance.helper");
const activity = require("../../helpers/log.helper");
const providerSync = require("./finance.provider-sync");

const pending = new Map();
const SYNC_LIMIT = 5;

/* Match bookings.helper.hostEarnsCents for discounts funded by the host, including the
   historical "coupen" spelling. Round the stored FLOAT discount before any subtraction. */
const SALES_CENTS_SQL = "ROUND((COALESCE(b.total_price, 0) - COALESCE(b.service_fee, 0)) * 100)";
const BASE_CENTS_SQL = `(${SALES_CENTS_SQL} - ROUND(COALESCE(b.dog_fee, 0) * 100))`;
const HOST_CENTS_SQL = `GREATEST(0, ${BASE_CENTS_SQL} - ROUND(COALESCE(b.sniffspace_fee, 0) * 100)
    - CASE WHEN b.discount_id <> 0 AND TRIM(b.discount_liability) = '2'
                AND LOWER(TRIM(b.discount_type)) IN ('coupon', 'coupen', 'book_again')
           THEN LEAST(ROUND(COALESCE(b.discountamout, 0) * 100), GREATEST(0, ${BASE_CENTS_SQL}))
           ELSE 0 END)`;

/**
 * Steps to the next calendar day without applying the server's time zone.
 *
 * @param {string} day - An ISO calendar date.
 * @returns {string} The following day.
 */
function nextDay(day) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

/**
 * Reads platform fee income and platform-issued credits in two bounded aggregate queries.
 * Bucket zero holds the rest of history. Visits use their calendar day while the wallet
 * records the actual time the credit was issued, including the Sydney daylight-saving offset.
 *
 * @param {string} today - The current Sydney day.
 * @param {{from: string, to: string}|null} range - Inclusive dashboard dates, or null for the monthly ledger.
 * @returns {Promise<object>} Booking and wallet aggregates, without customer or provider details.
 */
async function aggregates(today, range) {
  const key = range ? `${today}:${range.from}:${range.to}` : today;
  if (!pending.has(key)) {
    const read = readAggregates(today, range).finally(() => {
      if (pending.get(key) === read) pending.delete(key);
    });
    pending.set(key, read);
  }
  return pending.get(key);
}

/**
 * Limits the all-time reads even where the existing wallet table has no matching index.
 *
 * @param {string} today - The current Sydney day.
 * @param {{from: string, to: string}|null} range - Inclusive dates, or null for monthly reporting.
 * @param {boolean} selectedOnly - Restrict verified custom dates to the chosen booking and credit window.
 * @returns {Promise<object>} Aggregates shared only while the queries are in flight.
 */
async function readAggregates(today, range, selectedOnly = false) {
  const year = Number(today.slice(0, 4));
  const budget = Math.min(1500, positiveInt(process.env.LIST_QUERY_TIMEOUT_MS, 1500));
  const available = selectedOnly || (!range && await providerSync.availability());
  const end = nextDay(today);
  const from = range?.from ?? `${year}-01-01`;
  const until = range ? [nextDay(range.to), end].sort()[0] : end;
  const dates = {
    from, until, end, fromUtc: dayStartUtc(from), untilUtc: dayStartUtc(until), endUtc: dayStartUtc(end),
    admin: CREDIT_SNIFFSPACE, refund: creditForBooking("_%"),
  };
  /* The dashboard needs two sums only. Avoid grouping all historical bookings by period
     or sorting them by gateway. Both fee columns are stored as DECIMAL(10, 2). */
  const fees = "COALESCE(b.sniffspace_fee, 0) + COALESCE(b.service_fee, 0)";
  /* Keep the legacy statement free of new column references until the complete migration
     is present. No provider response or payment identifier is selected by the aggregate. */
  const synced = providerSync.SYNCED_SQL;
  const amounts = available ? `,
      SUM(CASE WHEN ${synced} THEN 1 ELSE 0 END) AS synced,
      SUM(CASE WHEN ${synced} THEN b.ss_paid_cents END) AS paid_cents,
      SUM(CASE WHEN ${synced} THEN b.ss_fee_cents END) AS fee_cents,
      MAX(CASE WHEN b.ss_sync_status IN ('review', 'synced') THEN 3 WHEN b.ss_sync_status = 'retry' THEN 2
               WHEN b.ss_sync_status = 'skipped' THEN 1 ELSE 0 END) AS attention` : "";
  // A wallet-only visit can retain a gateway method even when no external payment was made.
  const noReceipt = available ? "WHEN COALESCE(b.paid_from_other, 0) <= 0 THEN 'other'" : "";
  const completed = "FROM dtm_booking b WHERE b.booking_status = '4' AND COALESCE(b.is_deleted, 0) = 0";
  const commission = "ROUND(SUM(COALESCE(b.sniffspace_fee, 0)) * 100)";
  const processing = "ROUND(SUM(COALESCE(b.service_fee, 0)) * 100)";
  /* Separate the opening balance so a million historical bookings never enter a monthly
     grouping, payment split or host calculation. Both ranges use the status/date index. */
  const opening = selectedOnly ? "" : `
      0 AS period_no, 'other' AS gateway, 0 AS bookings, 0 AS gross_cents, 0 AS host_cents, 0 AS nonstandard,
      ${commission} AS commission_cents, ${processing} AS processing_cents
      ${available ? ", 0 AS synced, NULL AS paid_cents, NULL AS fee_cents, 0 AS attention" : ""}
      ${completed} AND b.booking_date >= '1000-01-01' AND b.booking_date < :from
      UNION ALL
      SELECT `;
  const detail = range && !selectedOnly ? `
      ROUND(COALESCE(SUM(${fees}), 0) * 100) AS all_cents,
      ROUND(COALESCE(SUM(CASE WHEN b.booking_date >= :from AND b.booking_date < :until
                              THEN ${fees} ELSE 0 END), 0) * 100) AS selected_cents
      ${completed} AND b.booking_date >= '1000-01-01' AND b.booking_date < :end` : `${opening}${selectedOnly ? "1" : "MONTH(b.booking_date)"} AS period_no,
      CASE ${noReceipt} WHEN b.payment_method = '1' THEN 'stripe'
           WHEN b.payment_method = '0' THEN 'paypal' ELSE 'other' END AS gateway,
      COUNT(*) AS bookings,
      SUM(${SALES_CENTS_SQL}) AS gross_cents, SUM(${HOST_CENTS_SQL}) AS host_cents,
      MAX(CASE WHEN b.service_fee = 1 AND ${SALES_CENTS_SQL} = ROUND(b.sniffspace_fee * 100) * 5
                AND ${HOST_CENTS_SQL} = ROUND(b.sniffspace_fee * 100) * 4 THEN 0 ELSE 1 END) AS nonstandard,
      ${commission} AS commission_cents, ${processing} AS processing_cents${amounts}
      ${completed} AND b.booking_date >= :from AND b.booking_date < :until
      GROUP BY period_no, gateway`;
  const walletBucket = range
    ? "CASE WHEN t.created_date >= :fromUtc AND t.created_date < :untilUtc THEN 1 ELSE 0 END"
    : `CASE WHEN t.created_date < :fromUtc THEN 0
            WHEN t.created_date < :feb THEN 1 WHEN t.created_date < :mar THEN 2
            WHEN t.created_date < :apr THEN 3 WHEN t.created_date < :may THEN 4
            WHEN t.created_date < :jun THEN 5 WHEN t.created_date < :jul THEN 6
            WHEN t.created_date < :aug THEN 7 WHEN t.created_date < :sep THEN 8
            WHEN t.created_date < :oct THEN 9 WHEN t.created_date < :nov THEN 10
            WHEN t.created_date < :dec THEN 11 ELSE 12 END`;
  if (!range) {
    ["feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].forEach((key, index) => {
      dates[key] = monthStartUtc(year, index + 2);
    });
  }
  const [[bookings], [credits]] = await Promise.all([
    sequelize.query(`SELECT /*+ MAX_EXECUTION_TIME(${budget}) */ ${detail}`, { replacements: dates }),
    sequelize.query(`SELECT /*+ MAX_EXECUTION_TIME(${budget}) */ ${walletBucket} AS period_no,
        CASE WHEN t.description = :admin THEN 'admin_credits' ELSE 'refunds' END AS category,
        COUNT(*) AS entries, SUM(ROUND(t.amount * 100)) AS amount_cents
      FROM dtm_dog_transaction t
      WHERE t.type = 'c' AND t.amount > 0 AND (t.description = :admin OR t.description LIKE :refund)
        AND t.created_date >= ${selectedOnly ? ":fromUtc" : "'1000-01-01'"} AND t.created_date < ${selectedOnly ? ":untilUtc" : ":endUtc"}
      GROUP BY period_no, category`, { replacements: dates }),
  ]);
  return { bookings, credits, available };
}

/**
 * Creates an empty booking breakdown, including wallet, free and unclassified bookings.
 *
 * @returns {object} Integer cents and the booking count.
 */
function emptySales() {
  return { bookings: 0, gross_cents: 0, host_cents: 0, commission_cents: 0, processing_cents: 0 };
}

/**
 * Keeps an absent settlement distinct from a verified payment with a zero fee.
 *
 * @returns {object} Booking and provider totals before any settlement has been counted.
 */
function emptyProvider() {
  return { ...emptySales(), synced: 0, paid_cents: null, fee_cents: null, net_cents: null };
}

/**
 * Reconciles a period in whole cents. Verified gateway fees are informational
 * and do not change the platform balance. Unknown fees must never be presented as zero.
 *
 * @param {object} source - The two query results.
 * @param {number|null} period - The month, or null for the combined year.
 * @param {number} opening - The preceding closing balance in cents.
 * @returns {object} Period totals, gateway split and closing balance.
 */
function calculate(source, period, opening) {
  const row = {
    month: period ?? 0, ...emptySales(), stripe: emptyProvider(), paypal: emptyProvider(), other: emptySales(),
    refunds: 0, refunds_cents: 0, admin_credits: 0, admin_credits_cents: 0,
  };
  let nonstandard = false;
  const attention = { stripe: 0, paypal: 0 };
  for (const item of source.bookings) {
    if (period === null ? !Number(item.period_no) : Number(item.period_no) !== period) continue;
    if (Number(item.nonstandard)) nonstandard = true;
    for (const key of Object.keys(emptySales())) {
      const value = Number(item[key] ?? 0);
      row[item.gateway][key] += value;
      row[key] += value;
    }
    if (item.gateway !== "other") attention[item.gateway] = Math.max(attention[item.gateway], Number(item.attention || 0));
    if (Number(item.synced) > 0 && item.gateway !== "other") {
      const provider = row[item.gateway];
      provider.synced += Number(item.synced);
      for (const key of ["paid_cents", "fee_cents"]) {
        provider[key] = (provider[key] ?? 0) + Number(item[key]);
      }
      // Only verified payments that balance to the cent enter these two sums.
      provider.net_cents = provider.paid_cents - provider.fee_cents;
    }
  }
  for (const item of source.credits) {
    if (period === null ? !Number(item.period_no) : Number(item.period_no) !== period) continue;
    row[item.category] += Number(item.entries);
    row[`${item.category}_cents`] += Number(item.amount_cents);
  }
  for (const key of ["stripe", "paypal"]) {
    const provider = row[key];
    if (!provider.bookings) {
      provider.fee_status = "empty";
      provider.paid_cents = provider.fee_cents = provider.net_cents = 0;
    } else if (!source.available) {
      provider.fee_status = "setup";
    } else if (provider.synced) {
      provider.fee_status = provider.synced === provider.bookings ? "complete" : "partial";
    } else {
      provider.fee_status = ["pending", "skipped", "retry", "review"][attention[key]];
    }
  }
  const gatewayPaid = (row.stripe.paid_cents ?? 0) + (row.paypal.paid_cents ?? 0);
  row.stripe_share = gatewayPaid > 0 ? (100 * (row.stripe.paid_cents ?? 0)) / gatewayPaid : null;
  row.stripe_fees_cents = row.stripe.fee_cents;
  row.paypal_fees_cents = row.paypal.fee_cents;
  row.synced = row.stripe.synced + row.paypal.synced;
  row.gateway_bookings = row.stripe.bookings + row.paypal.bookings;
  const known = row.synced > 0 || row.gateway_bookings === 0;
  row.paid_cents = known ? gatewayPaid : null;
  row.fee_cents = known ? (row.stripe.fee_cents ?? 0) + (row.paypal.fee_cents ?? 0) : null;
  row.provider_net_cents = known ? (row.stripe.net_cents ?? 0) + (row.paypal.net_cents ?? 0) : null;
  row.credits_cents = row.commission_cents + row.processing_cents;
  row.debits_cents = row.refunds_cents + row.admin_credits_cents;
  row.net_cents = row.credits_cents - row.debits_cents;
  row.balance_cents = opening + row.net_cents;
  row.standard_rates = row.bookings > 0 && !nonstandard && row.processing_cents === 100 * row.bookings
    && row.gross_cents === row.commission_cents * 5 && row.host_cents === row.commission_cents * 4;
  return row;
}

/**
 * Supplies every month so far in the current Sydney year, including months with no entries.
 *
 * @param {string} [today] - The current Sydney day.
 * @returns {Promise<object>} Year, monthly rows and year-to-date totals.
 */
async function ledger(today = siteNow().slice(0, 10)) {
  const source = await aggregates(today, null);
  const opening = calculate(source, 0, 0).net_cents;
  const months = [];
  for (let month = 1; month <= Number(today.slice(5, 7)); month++) {
    months.push(calculate(source, month, months.at(-1)?.balance_cents ?? opening));
  }
  return { year: Number(today.slice(0, 4)), months, ytd: calculate(source, null, opening), sync_available: source.available, sync_background: true, sync_limit: 25 };
}

/**
 * Returns the same all-time balance as the ledger alongside the selected dashboard period.
 *
 * @param {{from: string, to: string}} range - Inclusive Sydney calendar dates.
 * @param {string} [today] - The current Sydney day.
 * @returns {Promise<object>} All-time balance and selected platform income and debits in cents.
 */
async function summary(range, today = siteNow().slice(0, 10)) {
  const { bookings: [fees], credits } = await aggregates(today, range);
  const result = {
    balance_cents: Number(fees.all_cents), credits_cents: Number(fees.selected_cents),
    refunds_cents: 0, admin_credits_cents: 0,
  };
  for (const entry of credits) {
    result.balance_cents -= Number(entry.amount_cents);
    if (Number(entry.period_no) === 1) result[`${entry.category}_cents`] += Number(entry.amount_cents);
  }
  return result;
}

/**
 * Runs the same bounded provider reconciliation as the scheduled job. The HTTP request
 * cannot choose identifiers, batch size or mode. Only counters reach the client and log.
 *
 * @param {{id:number,role:object,user:object}} actor - The authorised signed-in administrator.
 * @returns {Promise<object>} A safe response describing the outcome.
 */
async function sync(actor) {
  let result;
  try {
    result = await providerSync.runBatch({ dryRun: false, limit: SYNC_LIMIT, actor });
  } catch {
    await activity.writeActivity({ user: actor.user, logType: "SS Bank sync", description: "Provider sync was interrupted. Check the latest records before retrying." });
    return fail(503, "ss_bank_failed", "Sync was interrupted. Check the latest records before trying again.");
  }
  if (result.status === "busy") return fail(409, "ss_bank_busy", "Another sync is running. Try again when it finishes.");
  if (result.status === "unavailable") return fail(503, "ss_bank_unavailable", "Sync needs the SS Bank database update. Contact an administrator.");
  if (result.status !== "ok" || result.dry_run !== false) return fail(503, "ss_bank_failed", "Sync could not run. Please try again later.");
  const { examined, synced, retry, review, skipped, stale, has_more } = result;
  const data = { examined, synced, retry, review, skipped, stale, has_more };
  pending.clear();
  await activity.writeActivity({
    user: actor.user, logType: "SS Bank sync", newData: data,
    description: `Checked ${examined} bookings. Synced ${synced}, retry ${retry}, review ${review}, skipped ${skipped}, changed ${stale}.`,
  });
  return ok("SS Bank sync finished.", "ss_bank_sync", data);
}

/**
 * Reconciles a custom date selection without reading an opening balance or earlier payments.
 *
 * @param {string} from - Inclusive first visit day.
 * @param {string} to - Inclusive final visit day.
 * @returns {Promise<object>} Completed visits and actual credits issued in this period.
 */
async function dateLedger(from, to) {
  const source = await readAggregates(siteNow().slice(0, 10), { from, to }, true);
  return { ...calculate(source, 1, 0), month: 0, balance_cents: null };
}

module.exports = { dateLedger, SALES_CENTS_SQL, HOST_CENTS_SQL, ledger, summary, sync, calculate };
