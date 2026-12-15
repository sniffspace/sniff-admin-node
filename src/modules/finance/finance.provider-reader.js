const gateway = require("../../services/gateway.service");

const RESPONSE_CODES = Object.freeze([
  "matched", "not_provider_payment", "invalid_amount", "missing_reference", "multiple_captures",
  "not_configured", "provider_busy", "provider_error", "payment_pending", "currency_mismatch",
  "reference_mismatch", "amount_mismatch", "invalid_breakdown", "timeout",
]);

/**
 * Parses decimal AUD without accepting a third significant fractional digit or rounding it.
 * @param {unknown} value - The amount supplied by PayPal or stored on the booking.
 * @returns {number|null} Whole cents, or null if precision would be lost.
 */
function cents(value) {
  const match = /^(\d{1,12})(?:\.(\d{1,2})0*)?$/.exec(String(value ?? "").trim());
  return match ? Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0")) : null;
}

/**
 * Reads an exact payment reference. Never guesses which payment belongs to a booking.
 * @param {object} row - The booking payment snapshot, excluding personal details.
 * @param {{signal?: AbortSignal}} options - Remaining time for this batch.
 * @returns {Promise<object>} A safe receipt or a classification that carries no amounts.
 */
async function readSettlement(row, { signal } = {}) {
  const method = String(row.payment_method);
  const provider = method === "0" ? "paypal" : method === "1" ? "stripe" : null;
  const paid = cents(row.paid_from_other);
  let source = null;
  let httpStatus = 0;
  let paymentStatus = null;
  const answer = (status, code) => ({
    status, code, provider,
    response: { code, status: paymentStatus, http_status: httpStatus, currency: status === "synced" ? "AUD" : null, source },
  });
  const requestError = () => {
    if (signal?.aborted) return answer("retry", "timeout");
    if (httpStatus === 401 || httpStatus === 403) return answer("retry", "not_configured");
    if (httpStatus === 429 || httpStatus === 408 || httpStatus >= 500 || !httpStatus) return answer("retry", "provider_busy");
    return answer("review", "provider_error");
  };
  const match = (reference, gross, fee, net) => {
    if (!Number.isSafeInteger(gross) || gross !== paid) return answer("review", "amount_mismatch");
    if (![fee, net].every(value => Number.isSafeInteger(value) && value >= 0) || net + fee !== gross) {
      return answer("review", "invalid_breakdown");
    }
    return { ...answer("synced", "matched"), reference, paid_cents: gross, fee_cents: fee, net_cents: net };
  };
  if (!provider || paid === 0) return answer("skipped", "not_provider_payment");
  if (paid == null) return answer("review", "invalid_amount");
  if (signal?.aborted) return answer("retry", "timeout");
  const references = [row.payment_intent, row.transcation_id].map(value => String(value || "").trim());
  if (provider === "stripe") {
    const ref = references.find(id => /^(?:pi|ch)_[a-zA-Z0-9]{1,110}$/.test(id));
    if (!ref) return answer("review", "missing_reference");
    const intent = ref.startsWith("pi_");
    source = intent ? "stripe_intent" : "stripe_charge";
    if (!gateway.stripeConfigured()) return answer("retry", "not_configured");
    const path = intent ? `/v1/payment_intents/${ref}?expand[]=latest_charge.balance_transaction`
      : `/v1/charges/${ref}?expand[]=balance_transaction`;
    const result = await gateway.stripeGet(path, signal);
    httpStatus = result.status;
    if (!result.ok) return requestError();
    const body = result.body;
    if (body?.id !== ref) return answer("review", "reference_mismatch");
    const charge = intent ? body.latest_charge : body;
    if (body.status !== "succeeded" || !charge?.paid || !charge.captured || !charge.balance_transaction) {
      return answer("retry", "payment_pending");
    }
    paymentStatus = "succeeded";
    const balance = charge.balance_transaction;
    if (!/^ch_[a-zA-Z0-9]{1,110}$/.test(charge.id) || (balance.source && balance.source !== charge.id)
      || (intent && charge.payment_intent && charge.payment_intent !== ref)) return answer("review", "reference_mismatch");
    if ([body, charge, balance].some(item => item.currency !== "aud")) return answer("review", "currency_mismatch");
    if (charge.amount_captured !== paid || (intent && body.amount_received != null && body.amount_received !== paid)) return answer("review", "amount_mismatch");
    return match(charge.id, balance.amount, balance.fee, balance.net);
  }

  const saved = gateway.capturesIn(row.payment_response);
  if (saved.length > 1) return answer("review", "multiple_captures");
  const captureId = saved[0];
  const orderId = references.find(id => /^[A-Z0-9]{17}$/.test(id));
  const ref = captureId || orderId;
  if (!ref || !/^[A-Z0-9]{17}$/.test(ref)) return answer("review", "missing_reference");
  source = captureId ? "paypal_capture" : "paypal_order";
  if (!gateway.paypalConfigured()) return answer("retry", "not_configured");
  const result = await gateway.paypalGet(captureId ? `/v2/payments/captures/${ref}` : `/v2/checkout/orders/${ref}`, signal);
  httpStatus = result.status;
  if (!result.ok) return requestError();
  if (result.body?.id !== ref) return answer("review", "reference_mismatch");
  const units = result.body.purchase_units;
  const captures = captureId ? [result.body] : Array.isArray(units) ? units.flatMap(unit =>
    Array.isArray(unit?.payments?.captures) ? unit.payments.captures : []) : [];
  if (captures.length > 1) return answer("review", "multiple_captures");
  const capture = captures[0];
  if (!["COMPLETED", "REFUNDED", "PARTIALLY_REFUNDED"].includes(capture?.status)) return answer("retry", "payment_pending");
  paymentStatus = capture.status;
  if (!/^[A-Z0-9]{17}$/.test(capture.id)) return answer("review", "reference_mismatch");
  const linkedOrder = capture.supplementary_data?.related_ids?.order_id;
  if (linkedOrder && orderId && orderId !== capture.id && linkedOrder !== orderId) return answer("review", "reference_mismatch");
  const { gross_amount: gross, paypal_fee: fee, net_amount: net } = capture.seller_receivable_breakdown || {};
  if ([capture.amount, gross, fee, net].some(item => item?.currency_code !== "AUD")) return answer("review", "currency_mismatch");
  if (cents(capture.amount.value) !== paid) return answer("review", "amount_mismatch");
  return match(capture.id, cents(gross.value), cents(fee.value), cents(net.value));
}

module.exports = { readSettlement, RESPONSE_CODES };
