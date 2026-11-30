const { sequelize } = require("../../bootstrap/database");
const gateway = require("../../services/gateway.service");
const { CLOCK_COLUMNS, CLOCK_JOINS } = require("./bookings.queries");
const { spaceTime } = require("../../helpers/space-time.helper");

const ppId = value => /^[A-Z0-9]{17}$/.test(value || "");
const money = value => value && value.value != null && /^[A-Z]{3}$/.test(value.currency_code || "") ? { value: String(value.value), currency: value.currency_code } : null;
const minor = (value, currency) => {
  if (!Number.isSafeInteger(value) || !/^[a-z]{3}$/i.test(currency || "")) return null;
  const unit = String(currency).toUpperCase();
  const digits = new Intl.NumberFormat("en-AU", {style:"currency", currency:unit}).resolvedOptions().maximumFractionDigits;
  return {value: (value / 10 ** digits).toFixed(digits), currency: unit};
};
const saved = (provider, message) => ({ source: "booking", provider, message });
const failure = (provider, r) => saved(provider, r.status === 404 ? "The provider could not find this reference." : "The provider could not confirm this payment. Try again.");

/** Reads only the exact payment referenced by the booking and returns approved display fields. */
async function paymentForRecord(b, revealed) {
  const refs = [b.transcation_id, b.payment_intent].map(value => String(value || "").trim());
  if (String(b.payment_method) === "1") {
    const ref = refs.find(value => /^(?:pi|ch)_[A-Za-z0-9]+$/.test(value));
    if (!ref) return saved("Stripe", "This legacy booking has no Stripe charge or payment intent reference.");
    if (!gateway.stripeConfigured()) return saved("Stripe", "Stripe is unavailable on this server.");
    const intent = ref.startsWith("pi_");
    const r = await gateway.stripeGet(intent ? "/v1/payment_intents/" + ref + "?expand[]=latest_charge.balance_transaction" : "/v1/charges/" + ref + "?expand[]=balance_transaction");
    if (!r.ok || r.body?.id !== ref) return failure("Stripe", r);
    const payment = r.body;
    const charge = intent ? payment.latest_charge : payment;
    const balance = charge?.balance_transaction;
    const card = charge?.payment_method_details?.card;
    return { source:"provider", provider:"Stripe", status:payment.status, reference:ref, charge:charge?.id || null,
      intent: intent ? ref : charge?.payment_intent || null, amount:minor(payment.amount,payment.currency),
      captured:minor(charge?.amount_captured,charge?.currency || payment.currency), refunded:minor(charge?.amount_refunded,charge?.currency || payment.currency),
      net:minor(balance?.net,balance?.currency), fee:minor(balance?.fee,balance?.currency),
      method: card ? [card.brand, revealed && /^\d{4}$/.test(card.last4) ? "ending in " + card.last4 : null].filter(Boolean).join(" ") : charge?.payment_method_details?.type || null,
      created: Number.isSafeInteger(payment.created) ? new Date(payment.created * 1000).toISOString() : null };
  }
  if (String(b.payment_method) !== "0") return saved("Booking record", "This booking has no external payment provider.");
  const captureId = gateway.capturesIn(b.payment_response).find(ppId) || (ppId(refs[0]) ? refs[0] : null);
  const orderId = refs.find(ppId);
  if (!captureId && !orderId) return saved("PayPal", "This booking has no PayPal capture or order reference.");
  if (!gateway.paypalConfigured()) return saved("PayPal", "PayPal is unavailable on this server.");
  let order;
  let cap;
  if (captureId) {
    const r = await gateway.paypalGet("/v2/payments/captures/" + captureId);
    if (r.ok && r.body?.id === captureId) cap = r.body;
    else if (r.status !== 404 && r.status !== 422) return failure("PayPal", r);
  }
  if (!cap && orderId) {
    const r = await gateway.paypalGet("/v2/checkout/orders/" + orderId);
    if (!r.ok || r.body?.id !== orderId) return failure("PayPal", r);
    order = r.body;
    const captures = (order.purchase_units || []).flatMap(unit => unit.payments?.captures || []);
    if (captures.length === 1) cap = captures[0];
    if (!cap) return {source:"provider",provider:"PayPal",status:order.status,reference:order.id,created:order.create_time, method:"PayPal",transactions:captures.map(c => ({ reference:c.id,status:c.status,amount:money(c.amount) }))};
  }
  if (!cap) return saved("PayPal", "PayPal could not confirm a capture for this booking.");
  const breakdown = cap.seller_receivable_breakdown;
  const captured = money(cap.amount);
  return {source:"provider", provider:"PayPal",status:cap.status,reference:cap.id,order:order?.id || cap.supplementary_data?.related_ids?.order_id || null,
    amount:captured, captured:["COMPLETED","REFUNDED","PARTIALLY_REFUNDED"].includes(cap.status) ? captured : null,
    refunded:cap.status === "REFUNDED" ? captured : null,
    fee:money(breakdown?.paypal_fee),net:money(breakdown?.net_amount),created:cap.create_time,method:"PayPal"};
}

/** Retrieves the stored record and asks its provider when the admin opens the payment. */
async function details(id, revealed) {
  const [[b]] = await sequelize.query(`SELECT b.space_id, b.payment_method, b.transcation_id, b.payment_intent, b.payment_response, b.paid_from_other, b.paid_from_wallet, ${CLOCK_COLUMNS}
    FROM dtm_booking b ${CLOCK_JOINS} WHERE b.id = :id AND COALESCE(b.is_deleted,0) = 0`, {replacements:{id}});
  if (!b) return {status:"0",code:404,type:"not_found",message:"That booking does not exist."};
  const data = await paymentForRecord(b, revealed);
  return {status:"1",code:200,type:"booking_payment",message:"Payment details",data:{...data, created_space_time:spaceTime(data.created, b), recorded_reference:b.transcation_id || b.payment_intent || null, recorded_paid:b.paid_from_other, recorded_wallet:b.paid_from_wallet}};
}
module.exports = { details, paymentForRecord };
