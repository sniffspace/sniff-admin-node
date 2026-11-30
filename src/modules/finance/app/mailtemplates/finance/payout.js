const { renderEmailLayout, renderParagraph } = require("../shared/emailLayout");

function formatPrice(value) {
  const num = Number(value);
  return `$${Number.isFinite(num) ? num.toFixed(2) : "0.00"}`;
}

function hostPayoutTemplate(view = {}) {
  const hostFirstName = view.hostFirstName || "there";
  const amount = formatPrice(view.amount);
  // CHANGE-1226 — the invoice arrives as a SIGNED download link (the same
  // Node-only endpoint the Invoices tab uses; regenerated per request,
  // stored nowhere). No attachment: that needed a Laravel-side change,
  // and the Laravel encryption service is not being redeployed.
  const invoiceUrl = String(view.invoiceUrl || "").trim();
  const invoiceButtonHtml = invoiceUrl
    ? `<p style="margin:24px 0;"><a href="${invoiceUrl}" style="display:inline-block;padding:12px 28px;background-color:#8DC63F;color:#ffffff;font-family:Arial,Helvetica,sans-serif;font-size:16px;font-weight:bold;text-decoration:none;border-radius:24px;">Download Invoice</a></p>`
    : "";

  const bodyHtml = `
    ${renderParagraph(`Hi ${hostFirstName},`)}
    ${renderParagraph("Congratulations! You made tails wag this month.")}
    ${renderParagraph(`Your payment of ${amount} for completed bookings has been transferred to your nominated bank account.`)}
    ${invoiceButtonHtml}
    ${renderParagraph("You can also download your invoice any time from your account's Invoices tab.")}
    ${renderParagraph("Thank you for your continuous support.")}
  `;

  return renderEmailLayout({
    title: "Your Sniffspace payout is on its way",
    preheader: `${amount} has been transferred to your bank account`,
    bodyHtml,
    footerHtml:
      '<p style="margin:24px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#5f6673;">Have a pawsome day :)<br><strong style="color:#182033;">Tracey &amp; Rafferty</strong></p>',
  });
}

module.exports = { hostPayoutTemplate };
