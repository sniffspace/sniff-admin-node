const amount = value => Math.round(Number(value || 0) * 100);
const currency = cents => "$" + (cents / 100).toFixed(2);

function timeMinutes(value) {
  const match = String(value || "").trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?$/i);
  if (!match) return null;
  let hours = Number(match[1]);
  if (Number(match[2]) > 59 || hours > (match[3] ? 12 : 23)) return null;
  if (match[3]) hours = hours % 12 + (match[3].toLowerCase() === "pm" ? 12 : 0);
  return hours * 60 + Number(match[2]);
}

function duration(booking) {
  const start = timeMinutes(booking.checkin_time);
  const end = timeMinutes(booking.checkout_time);
  if (start == null || end == null || end === start) return "";
  const minutes = (end - start + 1440) % 1440;
  if (end < start && minutes > 720) return "";
  const h = Math.floor(minutes / 60), m = minutes % 60;
  return [h ? h + (h > 1 && !m ? " hours" : " hour") : "", m ? m + " minutes" : ""].filter(Boolean).join(" ");
}

function discountLabel(b) {
  const code = String(b.discount_title || "").trim();
  const kind = String(b.discount_type || "").toLowerCase();
  if (code && ["gift","giftcard"].includes(kind)) return "Gift Card (****-****-****-" + (code.replace(/[^a-z0-9]/gi,"").slice(-4).toUpperCase() || "****") + ")";
  if (code && ["coupon","coupen"].includes(kind)) return "Coupon Code (" + code + ")";
  if (Number(b.discount) > 0) return Number(b.coupen_type) === 2 ? Number(b.discount) + "% discount" : currency(amount(b.discount)) + " flat discount";
  return "Discount";
}

/**
 * Works out the actual profit on a booking: SniffSpace's fees less what the payment provider charged
 * (client, 22 Dec 2026: "(Sniffspace fees + Service Fees) - payment provider charges").
 *
 * @param {number} feesCents - The commission plus the guest booking fee, in cents.
 * @param {{external_cents: number, fee_cents: number|null}|null} charge - What went through a payment provider and
 *   the fee the SS Bank sync recorded for it; null when this database has no payment-fee fields.
 * @returns {{state: string, provider_fee_cents: number|null, profit_cents: number|null}} The provider's charge and
 *   the profit. Both stay null until the fee is known, so the screen never shows a guess.
 */
function profitOf(feesCents, charge) {
  if (!charge) return { state: "unavailable", provider_fee_cents: null, profit_cents: null };
  if (!(charge.external_cents > 0)) return { state: "none", provider_fee_cents: 0, profit_cents: feesCents };
  if (charge.fee_cents == null) return { state: "pending", provider_fee_cents: null, profit_cents: null };
  return { state: "synced", provider_fee_cents: charge.fee_cents, profit_cents: feesCents - charge.fee_cents };
}

/**
 * Builds the customer payment breakdown and the host earnings from the booking's recorded charges.
 *
 * @param {object} b - The booking row.
 * @param {object[]} dogs - The booking's dogs with their recorded cost.
 * @param {{external_cents: number, fee_cents: number|null}|null} [charge] - The payment provider's charge, passed
 *   by the booking's own page and the refund popup's quote; when it is passed (even as null) the summary also carries `profit`.
 * @returns {object} The price summary.
 */
function priceSummary(b, dogs, charge) {
  const invited = Number(b.ref_id) > 0;
  const length = duration(b);
  const rows = dogs.map((dog,i) => ({
    label: [String(dog.dog_name || "").trim() || "Dog " + (i+1),length].filter(Boolean).join(" x "),
    cents: amount(dog.dog_cost) * (invited ? 2 : 1), included: amount(dog.dog_cost) <= 0
  }));
  const dogCosts = dogs.reduce((sum,dog) => sum + amount(dog.dog_cost),0);
  const dogFee = amount(b.dog_fee), service = amount(b.service_fee), total = amount(b.total_price), commission = amount(b.sniffspace_fee);
  if (dogFee > 0) rows.push({label:"Dog fee (Excluded)", cents:dogFee, included:false});
  const subtotal = dogCosts * (invited ? 2 : 1) + dogFee;
  const hasDiscount = Number(b.discount_id) > 0;
  const discount = hasDiscount ? amount(b.discountamout) : 0;
  const absorbed = hasDiscount && ["coupon","coupen","book_again"].includes(String(b.discount_type || "").trim().toLowerCase()) && String(b.discount_liability) === "2"
    ? Math.min(discount, Math.max(0,total-service-dogFee)) : 0;
  const inviteDiscount = invited ? dogCosts : 0;
  const base = Math.max(0,total - service - absorbed);
  const rate = base ? Math.round(commission * 10000 / base) / 100 : 0;
  const discountRow = hasDiscount ? {label:discountLabel(b),cents:discount}
    : inviteDiscount ? {label:"50% invite discount",cents:inviteDiscount} : null;
  return {
    rows,
    subtotal_cents: discountRow ? subtotal : null,
    discount: discountRow,
    total_cents: Math.max(0, subtotal + service - (discountRow?.cents || 0)),
    host_earnings_cents: Math.max(0, base - commission - dogFee),
    platform_fees: {
      commission_percent: Math.round(rate * 2) / 2,
      commission_cents: commission,
      guest_fee_cents: service,
      total_cents: commission + service,
    },
    ...(charge === undefined ? {} : { profit: profitOf(commission + service, charge) }),
  };
}
module.exports = { priceSummary };
