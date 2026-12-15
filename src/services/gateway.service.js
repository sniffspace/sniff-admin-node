// What Stripe or PayPal really charged Sniffspace on a booking's payment - read
// from the provider itself (owner, 2026-10-25: "dynamic banao, api way se waha se
// lao data ... payment provider ka ledger uska ... api se leke aao"). Read
// requests only (GETs, plus the POST for PayPal's sign-in token): nothing is
// created, refunded or moved.
//
//   Stripe  - the booking's PaymentIntent (pi_..., bookings since Jul 2025):
//             its charge's balance transaction carries the fee. Older bookings:
//             Stripe's own ledger - the guest's Stripe customer's charges around
//             the booking time, matched on the amount paid.
//   PayPal  - the capture saved with the payment (bookings since Sep 2025), asked
//             again from PayPal: seller_receivable_breakdown.paypal_fee. Older
//             bookings: PayPal's transaction search (its ledger), matched on the
//             amount and time.
//
// Keys come from .env only, under the app's own names (STRIPE_SECRET_KEY,
// PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET, PAYPAL_MODE or PAYPAL_BASE_URL). Every
// call is bounded (GATEWAY_TIMEOUT_MS) and never throws: the answer says why a fee
// could not be found. Under NODE_ENV=test no real request is ever made - a test
// must replace `transport.fetch`.
const { sequelize } = require("../bootstrap/database");
const { positiveInt } = require("../config/env");

const realFetch = (...args) => globalThis.fetch(...args);
const transport = { fetch: realFetch };
const STRIPE_API = "https://api.stripe.com";
/* Pinned so the answer's shape never changes with the account's default version (latest_charge exists from 2022-11-15). */
const STRIPE_VERSION = "2024-06-20";
const timeoutMs = () => positiveInt(process.env.GATEWAY_TIMEOUT_MS, 10000);
const CACHE_MS = 60 * 60 * 1000;
const cache = new Map();

const cents = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
};
const money = (c) => `$${(c / 100).toFixed(2)}`;

/** One HTTP call: {ok, status, body} - never throws. */
const call = async (url, options = {}) => {
  if (process.env.NODE_ENV === "test" && transport.fetch === realFetch) {
    return { ok: false, status: 0, body: null, error: "blocked_in_tests" };
  }
  try {
    const res = await transport.fetch(url, { ...options, signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs())]) : AbortSignal.timeout(timeoutMs()) });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { ok: res.ok, status: res.status, body };
  } catch (error) {
    return { ok: false, status: 0, body: null, error: error && error.name === "TimeoutError" ? "timeout" : "network" };
  }
};
const why = (provider, r) => {
  if (r.error === "blocked_in_tests") return `${provider} is not reached from tests.`;
  if (r.error === "timeout") return `${provider} did not answer in time. Try again in a moment.`;
  if (r.error) return `${provider} could not be reached right now. Try again in a moment.`;
  if (r.status === 401 || r.status === 403) return `${provider} refused the request: check the ${provider} keys (and, for PayPal's ledger, that Transaction Search is switched on for the app).`;
  if (r.status === 404) return `${provider} does not know this payment.`;
  return `${provider} answered with an error (${r.status}).`;
};

/* ---------------- Stripe ---------------- */

const stripeKey = () => String(process.env.STRIPE_SECRET_KEY || "").trim();
const stripeGet = (path, signal) => call(`${STRIPE_API}${path}`, { signal, headers: { Authorization: `Bearer ${stripeKey()}`, "Stripe-Version": STRIPE_VERSION } });
const feeFromBalanceTx = (bt) => (bt && typeof bt === "object" && Number.isInteger(bt.fee) ? bt.fee : null);

const stripeIntentFee = async (intentId) => {
  const r = await stripeGet(`/v1/payment_intents/${encodeURIComponent(intentId)}?expand[]=latest_charge.balance_transaction`);
  if (!r.ok) return { ok: false, reason: why("Stripe", r) };
  const charge = r.body && r.body.latest_charge;
  const fee = charge && feeFromBalanceTx(charge.balance_transaction);
  if (fee === null) return { ok: false, reason: "Stripe has no settled charge for this payment yet." };
  return { ok: true, fee_cents: fee, gross_cents: Number(charge.amount), reference: String(charge.id || intentId), source: "stripe_payment" };
};

/** Stripe's ledger: the customer's succeeded charges within 3 days of the booking, of exactly the amount paid. */
const stripeLedgerFee = async ({ customerId, amountCents, at }) => {
  const t = Math.floor(at.getTime() / 1000);
  const r = await stripeGet(`/v1/charges?customer=${encodeURIComponent(customerId)}&created[gte]=${t - 3 * 86400}&created[lte]=${t + 3 * 86400}&limit=100&expand[]=data.balance_transaction`);
  if (!r.ok) return { ok: false, reason: why("Stripe", r) };
  const found = ((r.body && r.body.data) || [])
    .filter((c) => c && c.status === "succeeded" && Number(c.amount) === amountCents && feeFromBalanceTx(c.balance_transaction) !== null)
    .sort((a, b) => Math.abs(a.created - t) - Math.abs(b.created - t))[0];
  if (!found) return { ok: false, reason: `Stripe's ledger has no ${money(amountCents)} charge for this guest around the booking time.` };
  return { ok: true, fee_cents: feeFromBalanceTx(found.balance_transaction), gross_cents: Number(found.amount), reference: String(found.id), source: "stripe_ledger" };
};

/* ---------------- PayPal ---------------- */

const paypalBase = () =>
  String(process.env.PAYPAL_BASE_URL || (String(process.env.PAYPAL_MODE || "").toLowerCase() === "live" ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com"))
    .trim()
    .replace(/\/+$/, "");
const paypalCreds = () => ({ id: String(process.env.PAYPAL_CLIENT_ID || "").trim(), secret: String(process.env.PAYPAL_CLIENT_SECRET || "").trim() });
let token = { value: "", until: 0, base: "" };

const paypalToken = async (signal) => {
  if (token.value && token.until > Date.now() && token.base === paypalBase()) return { ok: true, value: token.value };
  const { id, secret } = paypalCreds();
  const r = await call(`${paypalBase()}/v1/oauth2/token`, {
    method: "POST", signal,
    headers: { Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  if (!r.ok || !r.body || !r.body.access_token) return { ok: false, reason: why("PayPal", r) };
  token = { value: r.body.access_token, until: Date.now() + Math.max(Number(r.body.expires_in || 0) - 60, 60) * 1000, base: paypalBase() };
  return { ok: true, value: token.value };
};
const paypalGet = async (path, signal) => {
  const t = await paypalToken(signal);
  if (!t.ok) return { ok: false, status: 0, body: null, reason: t.reason };
  return call(`${paypalBase()}${path}`, { signal, headers: { Authorization: `Bearer ${t.value}` } });
};
const captureFee = (cap) => {
  const b = cap && cap.seller_receivable_breakdown;
  const fee = b && b.paypal_fee ? cents(b.paypal_fee.value) : null;
  const gross = b && b.gross_amount ? cents(b.gross_amount.value) : cap && cap.amount ? cents(cap.amount.value) : null;
  return fee === null || gross === null ? null : { fee_cents: fee, gross_cents: gross, reference: String(cap.id || "") };
};

/** The capture saved with the payment, asked again from PayPal (or, with only the order id, the order). */
const paypalPaymentFee = async ({ captureId, orderId }) => {
  if (captureId) {
    const r = await paypalGet(`/v2/payments/captures/${encodeURIComponent(captureId)}`);
    if (r.ok && captureFee(r.body)) return { ok: true, ...captureFee(r.body), source: "paypal_payment" };
    if (!r.ok && r.status !== 404) return { ok: false, reason: r.reason || why("PayPal", r) };
  }
  if (orderId) {
    const r = await paypalGet(`/v2/checkout/orders/${encodeURIComponent(orderId)}`);
    if (!r.ok) return { ok: false, reason: r.reason || why("PayPal", r) };
    const caps = ((r.body && r.body.purchase_units) || []).flatMap((u) => (u.payments && u.payments.captures) || []);
    const got = caps.map(captureFee).find(Boolean);
    if (got) return { ok: true, ...got, source: "paypal_payment" };
  }
  return { ok: false, reason: "PayPal has no completed capture for this payment." };
};

/** PayPal's ledger (Transaction Search): completed payments within 2 days of the booking, of exactly the amount paid. */
const paypalLedgerFee = async ({ amountCents, at, email }) => {
  const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
  const r = await paypalGet(
    `/v1/reporting/transactions?start_date=${encodeURIComponent(iso(new Date(at.getTime() - 2 * 86400000)))}&end_date=${encodeURIComponent(iso(new Date(at.getTime() + 2 * 86400000)))}&fields=transaction_info,payer_info&page_size=500`,
  );
  if (!r.ok) return { ok: false, reason: r.reason || why("PayPal", r) };
  const t = at.getTime();
  const candidates = ((r.body && r.body.transaction_details) || [])
    .map((d) => ({ info: d.transaction_info || {}, payer: d.payer_info || {} }))
    .filter((d) => cents(d.info.transaction_amount && d.info.transaction_amount.value) === amountCents && d.info.fee_amount && String(d.info.transaction_status || "S") === "S");
  const sameEmail = email ? candidates.filter((d) => String(d.payer.email_address || "").toLowerCase() === email.toLowerCase()) : [];
  const pick = (sameEmail.length ? sameEmail : candidates).sort((a, b) => Math.abs(Date.parse(a.info.transaction_initiation_date) - t) - Math.abs(Date.parse(b.info.transaction_initiation_date) - t))[0];
  if (!pick) return { ok: false, reason: `PayPal's ledger has no ${money(amountCents)} payment around the booking time.` };
  return { ok: true, fee_cents: Math.abs(cents(pick.info.fee_amount.value)), gross_cents: amountCents, reference: String(pick.info.transaction_id || ""), source: "paypal_ledger" };
};

/* ---------------- a booking's payment ---------------- */

const capturesIn = (response) => {
  try {
    const j = typeof response === "string" ? JSON.parse(response) : response;
    return ((j && j.purchase_units) || []).flatMap((u) => (u.payments && u.payments.captures) || []).map((c) => c && c.id).filter(Boolean);
  } catch {
    return [];
  }
};

/**
 * The provider fee on a booking's card / PayPal payment.
 * @returns {Promise<{ok: true, provider: "stripe"|"paypal", fee_cents: number, gross_cents: number, reference: string, source: string}
 *   | {ok: false, provider: string|null, reason: string}>}
 */
const feeForBooking = async (bookingId, { email = null } = {}) => {
  const hit = cache.get(Number(bookingId));
  if (hit && hit.at > Date.now() - CACHE_MS) return hit.value;
  const [[b]] = await sequelize.query(
    `SELECT b.id, b.payment_method, b.payment_intent, b.payment_response, b.paid_from_other, b.booking_created_dt, u.stripe_customer_id
       FROM dtm_booking b LEFT JOIN dtm_user u ON u.id = b.user_id WHERE b.id = :bookingId`,
    { replacements: { bookingId } },
  );
  if (!b) return { ok: false, provider: null, reason: "That booking does not exist." };
  const pm = String(b.payment_method ?? "");
  const paid = cents(b.paid_from_other) || 0;
  const at = b.booking_created_dt instanceof Date && !Number.isNaN(b.booking_created_dt.getTime()) ? b.booking_created_dt : null;
  const ref = String(b.payment_intent || "").trim();
  let value;
  if (pm === "1") {
    if (!stripeKey()) value = { ok: false, provider: "stripe", reason: "Stripe is not set up on this server (STRIPE_SECRET_KEY in the admin's .env)." };
    else if (/^pi_[A-Za-z0-9]+$/.test(ref)) value = { provider: "stripe", ...(await stripeIntentFee(ref)) };
    else if (b.stripe_customer_id && paid > 0 && at) value = { provider: "stripe", ...(await stripeLedgerFee({ customerId: String(b.stripe_customer_id), amountCents: paid, at })) };
    else value = { ok: false, provider: "stripe", reason: "This card payment has no Stripe reference and the guest has no Stripe customer to look it up by." };
  } else if (pm === "0") {
    const { id, secret } = paypalCreds();
    if (!id || !secret) value = { ok: false, provider: "paypal", reason: "PayPal is not set up on this server (PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET in the admin's .env)." };
    else {
      const captureId = capturesIn(b.payment_response)[0] || null;
      const orderId = /^[A-Z0-9]{17}$/.test(ref) ? ref : null;
      value = captureId || orderId ? { provider: "paypal", ...(await paypalPaymentFee({ captureId, orderId })) } : null;
      if ((!value || !value.ok) && paid > 0 && at) {
        const ledger = await paypalLedgerFee({ amountCents: paid, at, email });
        if (ledger.ok || !value) value = { provider: "paypal", ...ledger };
      }
      if (!value) value = { ok: false, provider: "paypal", reason: "This PayPal payment has no reference and no amount to look it up by." };
    }
  } else value = { ok: false, provider: null, reason: pm === "2" ? "This booking was paid from the wallet: no card or PayPal fee was charged." : "No card or PayPal payment was taken for this booking." };
  if (value.ok) cache.set(Number(bookingId), { at: Date.now(), value });
  return value;
};

/** The share of a payment's fee that goes with the amount being returned (all of it when the whole payment goes back). */
const shareOf = (fee, amountCents) => {
  if (!fee || !fee.ok || !fee.gross_cents) return 0;
  if (amountCents >= fee.gross_cents) return fee.fee_cents;
  return Math.round((fee.fee_cents * amountCents) / fee.gross_cents);
};

module.exports = { stripeGet, paypalGet, stripeConfigured: () => Boolean(stripeKey()), paypalConfigured: () => Boolean(paypalCreds().id && paypalCreds().secret), feeForBooking, shareOf, transport, stripeIntentFee, stripeLedgerFee, paypalPaymentFee, paypalLedgerFee, capturesIn, _cache: cache, _resetToken: () => (token = { value: "", until: 0, base: "" }) };
