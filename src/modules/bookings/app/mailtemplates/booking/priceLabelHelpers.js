const { escapeHtml } = require("../shared/emailLayout");

// CHANGE-873/874/876 — shared between guest.js and host.js so the discount
// breakdown label can never drift apart between the two emails. Mirrors
// sniff-react/lib/services/booking-price-panel.ts's
// formatDiscountBreakdownLabel/maskDiscountCode exactly: a real coupon code
// (`discount.type === "coupon"`) is shown in full — "Coupon Code (WELCOME15)"
// — a real gift card (`"gift"`/`"giftcard"`) is masked to its last 4
// characters — "Gift Card (****-****-****-4E27)" — and any other discount
// type (e.g. the automatic "book_again" discount, which has no user-facing
// code) falls back to the plain percentage/flat wording.
function maskDiscountCode(code) {
  const alphanumeric = String(code || "").replace(/[^a-z0-9]/gi, "");
  const last4 = alphanumeric.slice(-4).toUpperCase();
  return `****-****-****-${last4 || "****"}`;
}

function formatDiscountBreakdownLabel(discountInfo) {
  const fallback = discountInfo?.discountLabel || "Discount";
  const code = String(discountInfo?.title || "").trim();
  if (!code) return fallback;

  const discountType = String(discountInfo?.type || "").trim().toLowerCase();
  if (discountType === "gift" || discountType === "giftcard") {
    return `Gift Card (${maskDiscountCode(code)})`;
  }
  // BUG-1747 - the column stores "coupen", not "coupon" (187 of 187 real
  // coupon bookings on live). Testing only for the correct spelling meant this
  // branch never ran, so every coupon booking printed the generic "15%
  // discount" wording and the owner's 2026-08-18 instruction to show the code
  // in full never took effect anywhere.
  if (discountType === "coupon" || discountType === "coupen") {
    return `Coupon Code (${code})`;
  }
  return fallback;
}

// CHANGE-878 — a light background band behind "Booking Breakdown"/
// "Discounts"/"Your Earnings" so each Price Summary sub-section reads as
// visually distinct, matching the app's `priceBreakdownHeadingBar` style
// (sniff-react/styles/booking-detail.styles.ts) with the same neutral
// gray-green tint (not the brand-green used by the highlighted total box,
// so the two don't visually compete).
const priceText = (value, fallback = "N/A") =>
  escapeHtml(value == null || value === "" ? fallback : value);

// BUG-1077: full-width, table-cell-spaced bands avoid the uneven pills and
// collapsed table margins seen across Gmail/Outlook renderers.
function renderPriceSectionHeading(label) {
  return `
    <table width="100%" data-price-section="${escapeHtml(
      label
    )}" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;border-collapse:collapse;">
      <tr>
        <td style="padding:14px 0 8px;">
          <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;border-collapse:collapse;">
            <tr>
              <td style="background:#f7f9f3;border-radius:6px;padding:7px 10px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.3;font-weight:700;color:#5f6673;text-transform:uppercase;">${escapeHtml(
                label
              )}</td>
            </tr>
          </table>
        </td>
      </tr>
    </table>`;
}

function renderPriceRows(rows = [], { trailingRowsHtml = "" } = {}) {
  const rowHtml = rows
    .map((row) => {
      const labelColor = escapeHtml(row.labelColor || "#182033");
      const valueColor = escapeHtml(row.valueColor || "#182033");
      const subtitleColor = escapeHtml(row.subtitleColor || "#65b32e");

      return `
      <tr data-price-row="true">
        <td width="72%" valign="top" style="width:72%;padding:9px 12px 9px 0;border-bottom:1px solid #edf1ea;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.35;font-weight:700;color:${labelColor};word-break:break-word;overflow-wrap:anywhere;">${priceText(
        row.title
      )}${
            row.subtitle
              ? `<div style="padding-top:2px;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.35;font-weight:400;color:${subtitleColor};">${priceText(
                  row.subtitle
                )}</div>`
              : ""
          }</td>
        <td width="28%" align="right" valign="top" style="width:28%;padding:9px 0;border-bottom:1px solid #edf1ea;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.35;font-weight:700;color:${valueColor};white-space:nowrap;">${priceText(
          row.value
        )}</td>
      </tr>`;
    })
    .join("");

  return `
    <table width="100%" data-price-rows="true" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;table-layout:fixed;border-collapse:collapse;">
      ${rowHtml}
      ${trailingRowsHtml}
    </table>`;
}

function renderPriceTotal({ label, value, caption = "" } = {}) {
  return `
    <table width="100%" data-price-total="true" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;table-layout:fixed;border-collapse:separate;border-spacing:0;background:#edf8e8;border:1px solid #dce8d5;border-radius:8px;margin-top:14px;">
      <tr>
        <td width="72%" valign="top" style="width:72%;padding:14px 12px 14px 16px;font-family:Arial,Helvetica,sans-serif;font-size:17px;line-height:1.35;font-weight:700;color:#182033;word-break:break-word;overflow-wrap:anywhere;">
          ${priceText(label)}
          ${
            caption
              ? `<div style="padding-top:4px;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.35;font-weight:700;color:#65b32e;">${priceText(
                  caption
                )}</div>`
              : ""
          }
        </td>
        <td width="28%" align="right" valign="top" style="width:28%;padding:14px 16px 14px 0;font-family:Arial,Helvetica,sans-serif;font-size:17px;line-height:1.35;font-weight:700;color:#182033;white-space:nowrap;">${priceText(
          value
        )}</td>
      </tr>
    </table>`;
}

module.exports = {
  maskDiscountCode,
  formatDiscountBreakdownLabel,
  renderPriceRows,
  renderPriceSectionHeading,
  renderPriceTotal,
};
