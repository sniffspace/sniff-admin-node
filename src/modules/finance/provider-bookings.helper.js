const { storedInstant } = require("../../helpers/clock.helper");
const { dayOrNull } = require("../../helpers/db-date.helper");
const { RESPONSE_CODES } = require("./finance.provider-reader");
const { calculate, dateLedger } = require("./finance.ss-bank");
const sync = require("./finance.provider-sync");
const { readReport, BOOKING_STATES, MONEY_FILTERS } = require("./provider-bookings.queries");

/**
 * Rejects integer overflow instead of rounding a provider amount or total.
 *
 * @param {number|string|null} value - A database integer, aggregate or empty sum.
 * @returns {number} The exact integer, with zero for an empty sum.
 */
function integer(value) {
  const number = Number(value ?? 0);
  if (!Number.isSafeInteger(number)) {
    const error = new RangeError("Report amount cannot be represented exactly.");
    error.code = "UNSAFE_REPORT_AMOUNT";
    throw error;
  }
  return number;
}

/**
 * Exposes only recognised provider and worker outcomes, never arbitrary response text.
 *
 * @param {object} row - Public response fields extracted by the database.
 * @returns {object|null} Safe values only, or null for an unrecognised response.
 */
function safeResponse(row) {
  const recognised = RESPONSE_CODES.includes(row.response_code) || sync.WORKER_CODES.includes(row.response_code);
  const sources = row.provider === "stripe" ? ["stripe_intent", "stripe_charge"] : ["paypal_order", "paypal_capture"];
  const statuses = row.provider === "stripe" ? ["succeeded"] : ["COMPLETED", "REFUNDED", "PARTIALLY_REFUNDED"];
  const response = {
    code: recognised ? row.response_code : null,
    status: statuses.includes(row.response_status) ? row.response_status : null,
    http_status: /^[1-5]\d{2}$/.test(String(row.response_http_status)) ? Number(row.response_http_status) : null,
    currency: row.response_currency === "AUD" ? "AUD" : null,
    source: sources.includes(row.response_source) ? row.response_source : null,
  };
  return Object.values(response).some(value => value !== null) ? response : null;
}

/**
 * Maps only the public booking reference and verified settlement fields into the API.
 *
 * @param {object} row - An eligible booking on the requested page.
 * @returns {object} The public booking-level provider report.
 */
function booking(row) {
  return {
    id: Number(row.id), booking_id: String(row.booking_id || ""), booking_date: dayOrNull(row.booking_date),
    booking_state: Object.keys(BOOKING_STATES).find(key => BOOKING_STATES[key] === String(row.booking_status)),
    provider: row.provider, sync_status: row.sync_status,
    ...(row.booking_cents == null ? {} : { booking_cents: integer(row.booking_cents),
      guest_cents: integer(row.guest_cents), wallet_cents: integer(row.wallet_cents) }),
    paid_cents: row.paid_cents == null ? null : integer(row.paid_cents),
    fee_cents: row.fee_cents == null ? null : integer(row.fee_cents),
    net_cents: row.net_cents == null ? null : integer(row.net_cents),
    sync_at: storedInstant(row.sync_at)?.toISOString() ?? null, response: safeResponse(row),
  };
}

/**
 * Reconciles the two grouped totals independently of the requested page size.
 * Credits issued against the whole account cannot be attributed to a payment filter.
 *
 * @param {object[]} rows - At most two groups joined to a single limited page.
 * @returns {object} Selected receipts, completed earnings and their individual visits.
 */
function periodReport(rows) {
  const groups = new Map();
  const visits = new Map();
  let completed = 0;
  for (const row of rows) {
    if (row.id != null && !visits.has(row.id)) visits.set(row.id, booking(row));
    if (groups.has(row.gateway)) continue;
    completed += integer(row.completed);
    groups.set(row.gateway, {
      gateway: row.gateway, period_no: 1, bookings: integer(row.total), synced: integer(row.synced),
      paid_cents: integer(row.total_paid), net_cents: integer(row.total_net), fee_cents: integer(row.total_fee),
      gross_cents: integer(row.gross_cents), commission_cents: integer(row.commission_cents),
      processing_cents: integer(row.processing_cents), host_cents: integer(row.host_cents),
      nonstandard: 1, attention: integer(row.attention),
    });
  }
  const row = calculate({ bookings: [...groups.values()], credits: [], available: true }, null, 0);
  for (const [key, value] of Object.entries(row)) if (key.endsWith("_cents")) integer(value);
  return {
    total: row.bookings, rows: [...visits.values()],
    summary: { synced: row.synced, paid_cents: integer(row.paid_cents),
      fee_cents: integer(row.fee_cents), net_cents: integer(row.provider_net_cents) },
    period: { ...row, completed, balance_cents: null, net_cents: null, debits_cents: null,
      refunds: null, refunds_cents: null, admin_credits: null, admin_credits_cents: null },
  };
}

/**
 * Uses the Bookings list's own masking rules and restricts lookups to this page.
 *
 * @param {object} result - Non-identifying payment rows and whole-selection totals.
 * @param {object[]} rows - The bounded projection from an authorised read.
 * @param {boolean} revealed - Whether this session unlocked real identities.
 * @returns {Promise<object>} Receipt rows with a safe subset of the Booking list fields.
 */
async function addVisits(result, rows, revealed) {
  const { shapeRow } = require("../bookings/bookings.helper");
  const { identity } = require("../../services/identity.service");
  const { listIdentity, listIdentityNotice } = require("../../helpers/list-identity.helper");
  const indexed = new Map(rows.filter(row => row.id != null).map(row => [Number(row.id), row]));
  const ids = [...new Set([...indexed.values()].flatMap(row => [row.user_id, row.space_owner_id]).filter(Boolean))];
  const lookup = revealed && ids.length ? await identity.forList(ids) : null;
  for (const item of result.rows) {
    const { space, guest, host, from, to, zone, dogs } = shapeRow(indexed.get(item.id), lookup, revealed);
    item.visit = { space, guest, host, from, to, zone, dogs };
  }
  return { ...result, ...listIdentity(revealed, lookup), notice: listIdentityNotice(revealed, lookup) };
}

const pendingReports = new Map();

/**
 * Shares simultaneous identical reads before any identity lookup, dropping the entry on success or failure.
 *
 * @param {object} query - Validated search conditions.
 * @param {object} paging - Whitelisted sort and page bounds.
 * @param {boolean} visits - Whether the raw projection needs masked visit fields.
 * @returns {Promise<object|null>} Request-scoped SQL results, never a cached balance or identity.
 */
async function readSelection(query, paging, visits) {
  const key = JSON.stringify([Object.entries(query).sort(([a], [b]) => a.localeCompare(b)), paging, visits, sync.revision()]);
  if (pendingReports.has(key)) return pendingReports.get(key);
  const read = (async () => {
    const datesOnly = query.period && query.date_from && query.date_to && !query.search
      && !query.provider && !query.booking_state && !query.sync_status
      && !Object.keys(MONEY_FILTERS).some(field => query[field + "_min"] != null || query[field + "_max"] != null);
    const rows = await readReport(datesOnly ? { ...query, period: undefined } : query, paging, visits);
    const ledger = datesOnly ? await dateLedger(query.date_from, query.date_to) : null;
    return { rows, ledger };
  })().finally(() => pendingReports.delete(key));
  pendingReports.set(key, read);
  return read;
}

/**
 * Reads exact totals only when the reviewed settlement columns and indexes are available.
 *
 * @param {object} query - Validated filters.
 * @param {object} paging - Validated ordering and paging.
 * @param {object} access - Booking and identity access from the session only.
 * @returns {Promise<object|null>} The requested page and summary, or null before setup.
 */
async function report(query, paging, { visits = false, revealed = false } = {}) {
  if (!await sync.availability()) return null;
  const selection = await readSelection(query, paging, visits);
  const { rows, ledger } = selection;
  const totals = rows[0];
  const result = query.period && !ledger ? periodReport(rows) : {
    total: integer(totals.total),
    summary: {
      synced: integer(totals.synced), paid_cents: integer(totals.total_paid),
      fee_cents: integer(totals.total_fee), net_cents: integer(totals.total_net),
    },
    rows: rows.filter(row => row.id != null).map(booking),
  };
  if (query.amounts) {
    // Each gateway's totals repeat for every visible ID. Count each group exactly once.
    const groups = new Map(rows.map(row => [row.gateway, row]));
    const sum = key => integer([...groups.values()].reduce((amount, item) => amount + integer(item[key]), 0));
    Object.assign(result.summary, { booking_cents: sum("all_bookings"), guest_cents: sum("all_guests"), wallet_cents: sum("all_wallet") });
  }
  if (ledger) {
    for (const [key, value] of Object.entries(ledger)) if (key.endsWith("_cents")) integer(value);
    result.date_ledger = ledger;
  }
  return visits ? addVisits(result, rows, revealed) : result;
}

module.exports = { report };
