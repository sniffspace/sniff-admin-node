const path = require("path");
const { escapeHtml, renderEmailLayout } = require("../shared/emailLayout");
const { renderGuestRatingChip } = require("../booking/guestRatingChip");

const trimTrailingSlash = (value) => String(value || "").trim().replace(/\/+$/, "");

const replaceTemplateVariables = (template, replacements = {}) =>
  Object.entries(replacements).reduce((html, [key, value]) => {
    const safeValue = value == null ? "" : String(value);
    return html.split(key).join(safeValue);
  }, template);

const fill = (text, replacements = {}) =>
  escapeHtml(replaceTemplateVariables(text, replacements));

const fillRaw = (text, replacements = {}) => replaceTemplateVariables(text, replacements);

const row = (label, value) => {
  const renderedValue = String(value || "").trim();
  if (!renderedValue) return "";

  return `
    <tr>
      <td style="padding:8px 0;font-family:Arial, Helvetica, sans-serif;font-size:14px;line-height:1.45;color:#5f6673;">${escapeHtml(label)}</td>
      <td align="right" style="padding:8px 0;font-family:Arial, Helvetica, sans-serif;font-size:14px;line-height:1.45;color:#182033;font-weight:700;">${renderedValue}</td>
    </tr>`;
};

// BUG-1748 - a full-width line inside a detail card, for something that is
// NOT a figure in the card's column. Used for the discount on a cancellation:
// see the credit card below for why it must not be a money row.
const noteRow = (text) => {
  const body = String(text || "").trim();
  if (!body) return "";

  return `
    <tr>
      <td colspan="2" style="padding:10px 0 0;border-top:1px solid #e6ece2;font-family:Arial, Helvetica, sans-serif;font-size:13px;line-height:1.5;color:#5f6673;">${escapeHtml(body)}</td>
    </tr>`;
};

const detailCard = (title, rowsHtml) => `
  <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:separate;border-spacing:0;margin:0 0 18px;background:#ffffff;border:1px solid #dce8d5;border-radius:8px;">
    <tr>
      <td style="padding:18px 20px;">
        <p style="margin:0 0 10px;font-family:Arial, Helvetica, sans-serif;font-size:16px;line-height:1.4;color:#182033;font-weight:700;">${escapeHtml(title)}</p>
        <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;">${rowsHtml}</table>
      </td>
    </tr>
  </table>`;

const noticeCard = (html) => `
  <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:separate;border-spacing:0;margin:0 0 18px;background:#edf8e8;border:1px solid #65b32e;border-radius:8px;">
    <tr>
      <td style="padding:18px 20px;font-family:Arial, Helvetica, sans-serif;font-size:15px;line-height:1.55;color:#182033;">${html}</td>
    </tr>
  </table>`;

const section = (title, html) => {
  const body = String(html || "").trim();
  if (!body) return "";

  return `
    <div style="margin:0 0 18px;">
      <p style="margin:0 0 6px;font-family:Arial, Helvetica, sans-serif;font-size:15px;line-height:1.45;color:#182033;font-weight:700;">${escapeHtml(title)}</p>
      <div style="font-family:Arial, Helvetica, sans-serif;font-size:14px;line-height:1.55;color:#5f6673;">${body}</div>
    </div>`;
};

const button = (href, label) => `
  <table cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;margin:18px 0;">
    <tr>
      <td style="background:#65b32e;border-radius:999px;">
        <a href="${escapeHtml(href || "#")}" target="_blank" style="display:inline-block;padding:12px 22px;font-family:Arial, Helvetica, sans-serif;font-size:15px;line-height:1;color:#ffffff;text-decoration:none;font-weight:700;">${escapeHtml(label || "View")}</a>
      </td>
    </tr>
  </table>`;

const signature = `
  <p style="margin:24px 0 0;font-family:Arial, Helvetica, sans-serif;font-size:15px;line-height:1.5;color:#5f6673;">Have a pawsome day :)</p>
  <p style="margin:2px 0 0;font-family:Arial, Helvetica, sans-serif;font-size:15px;line-height:1.5;color:#182033;font-weight:700;">Tracey &amp; Rafferty</p>`;

const supportText = (replacements) =>
  `<p style="margin:0;font-family:Arial, Helvetica, sans-serif;font-size:14px;line-height:1.55;color:#5f6673;">If you need help, please contact the <a href="${escapeHtml(
    replacements["[SUPPORTURL]"] || "#"
  )}" target="_blank" style="color:#65b32e;text-decoration:underline;">Sniffspace Support Team</a>.</p>`;

/**
 * BUG-2068 - a gift card is money that was actually paid; a coupon is not.
 * Both arrive in the same `discount_type` column, spelled "gift" by the legacy
 * site and "giftcard" by this one.
 */
const isGiftFundedDiscount = (meta = {}) =>
  ["gift", "giftcard"].includes(String(meta?.discountType || "").trim().toLowerCase());

/**
 * BUG-1748 - "this booking used X" for the cancellation credit card.
 * Empty when the booking carried no discount, which is most of them.
 *
 * BUG-2068 - only a GIFT CARD gets a sentence now. A coupon is shown as a real
 * money row instead (see below), because it genuinely is subtracted from the
 * credit: the guest never paid it, so it never comes back.
 */
const cancellationDiscountNote = (meta = {}) => {
  const label = String(meta?.discountLabel || "").trim();
  const amount = String(meta?.discountAmount || "").trim();
  if (!label || !amount || !isGiftFundedDiscount(meta)) return "";

  return (
    `This booking used a gift card worth ${amount}. ` +
    "That amount goes back onto the gift card, and the rest of your credit goes to your wallet."
  );
};

/**
 * BUG-2068 - the coupon row of the credit card. Shown as a negative amount so
 * the four numbers read down the column and actually add up: booking cost,
 * minus the Guest Booking Fee, minus the discount, equals the total credit.
 */
const cancellationDiscountRow = (meta = {}) => {
  const label = String(meta?.discountLabel || "").trim();
  const amount = String(meta?.discountAmount || "").trim();
  if (!label || !amount || isGiftFundedDiscount(meta)) return "";

  return row(`Discount applied (${label})`, `-${amount}`);
};

const renderCancellation = (templateKey, replacements, meta = {}) => {
  if (templateKey === "booking-cancel-admin") {
    return {
      title: "Booking cancelled",
      preheader: fill("Booking #[BOOKINGID] has been cancelled by [USERNAME] for [SPACE]", replacements),
      bodyHtml: noticeCard(
        `<p style="margin:0;">${fill(
          "Booking #[BOOKINGID] has been cancelled by [USERNAME] for [SPACE].",
          replacements
        )}</p>`
      ),
    };
  }

  const isGuest = templateKey === "guest-booking-cancellation";
  const rows = isGuest
    ? row("Booking ID", fillRaw("[BOOKINGNUMBER]", replacements)) +
      row("Space", fillRaw("[ADDRESS]", replacements)) +
      row("Booking time", fillRaw("[BOOKINGDATETIME]", replacements))
    : row("Booking ID", fillRaw("[BOOKINGNUMBER]", replacements)) +
      row("Booked date", fillRaw("[BOOKDATE]", replacements)) +
      row("Booked time", fillRaw("[BOOKTIME]", replacements)) +
      // CHANGE-3109 - the guest's average star rating as a chip right after the guest's name, for
      // the host only ("4.7 (3 reviews)" / "No reviews yet"); no chip when there is nothing to say.
      row("Guest name", `${fillRaw("[GUESTNAME]", replacements)}${renderGuestRatingChip(meta?.guestRatingText)}`);

  const creditHtml =
    isGuest && Number(meta.refundAmount || replacements["[AMOUNT]"] || 0) > 0
      ? detailCard(
          "Credit details",
          // BUG-890: "Booking cost" must show the real pre-fee subtotal, not
          // [AMOUNT] (the already net-of-fee refund total) — otherwise this
          // row and the Service fee row below it both looked "consistent"
          // while actually misrepresenting what was withheld from the refund.
          row("Booking cost", `$${fillRaw("[SUBTOTAL]", replacements)}`) +
            row("Guest Booking Fee", `$${fillRaw("[SERVICEFEE]", replacements)}`) +
            // BUG-2068 - a coupon IS subtracted from the credit now (it was
            // never paid in the first place), so it belongs in the column where
            // the reader can subtract it. Sits above the total for that reason.
            // A gift card is not shown here: its money really was paid, comes
            // back to the card, and is explained in the note below instead.
            cancellationDiscountRow(meta) +
            row("Total credit", `$${fillRaw("[TOTAL]", replacements)}`) +
            // BUG-1748 - name the discount this booking used, so the credit can
            // be reconciled against what the guest actually paid.
            noteRow(cancellationDiscountNote(meta))
        )
      : "";

  return {
    title: "Booking cancelled",
    preheader: isGuest
      ? "Your Sniffspace booking has been cancelled."
      : "A Sniffspace booking has been cancelled.",
    bodyHtml:
      noticeCard(
        `<p style="margin:0;font-weight:700;">${
          isGuest
            ? "Your Sniffspace booking has been cancelled."
            : "Your Sniffspace booking is cancelled."
        }</p>`
      ) +
      detailCard("Booking details", rows) +
      creditHtml +
      (isGuest
        ? ""
        : noticeCard(
            '<p style="margin:0;">Your space for the cancelled time will now be available for a new booking.</p>'
          )) +
      supportText(replacements),
  };
};

const renderReschedule = (templateKey, replacements) => {
  const isGuest = templateKey === "guest-booking-rescheduled";
  const dateRows =
    row("New booked date", fillRaw("[NEWBOOKDATE]", replacements)) +
    row("New booked time", fillRaw("[NEWBOOKTIME]", replacements));
  const priceRows = isGuest
    ? row("Payment method", fillRaw("[PAYMENTMETHOD]", replacements)) +
      row("Total payment", fillRaw("[TOTALPAYMENT]", replacements)) +
      row("Transaction", fillRaw("[TRANSACTIONDATETIME]", replacements))
    : row(fillRaw("[PRICEITEMLABEL]", replacements), fillRaw("[PRICEITEMVALUE]", replacements)) +
      row(fillRaw("[SERVICEFEELABEL]", replacements), fillRaw("[SERVICEFEEVALUE]", replacements)) +
      row("Total payment", fillRaw("[TOTALPAYMENT]", replacements));

  return {
    title: "Booking rescheduled",
    preheader: isGuest
      ? fill("Your booking for [SPACENAME] has been successfully rescheduled.", replacements)
      : fill("Your space booking ID [BOOKINGNUMBER] has been rescheduled.", replacements),
    bodyHtml:
      noticeCard(
        `<p style="margin:0;font-weight:700;">${
          isGuest
            ? fill("Your booking for space [SPACENAME] has been successfully rescheduled.", replacements)
            : fill(
                "Your space booking ID [BOOKINGNUMBER] has been rescheduled from [OLDDATETIME] to [NEWDATETIME].",
                replacements
              )
        }</p>`
      ) +
      detailCard(
        fillRaw("[SPACENAME]", replacements) || "Space",
        row("Address", fillRaw("[ADDRESS]", replacements))
      ) +
      detailCard("New booking details", dateRows) +
      section("People attending this booking", fill("[PEOPLEATTENDING]", replacements)) +
      (isGuest
        ? section("Special conditions / Suitability", fill("[SPECIALCONDITIONS]", replacements)) +
          section("Additional / Parking & Access Instructions", fill("[PARKINGANDACCESS]", replacements)) +
          detailCard("Price details", priceRows) +
          section("Space rules by host", fillRaw("[SPACERULES]", replacements)) +
          section("General considerations", fillRaw("[GENERALCONSIDERATIONS]", replacements))
        : detailCard("Price details", priceRows) +
          section(
            "Friend invitations",
            `<strong>${fill("[INVITE_SENT]", replacements)}</strong><br>${fill("[INVITE_NOTE]", replacements)}`
          ) +
          button(fillRaw("[MESSAGEGUESTURL]", replacements), "Message Guest") +
          noticeCard(
            '<p style="margin:0 0 8px;font-weight:700;">Please note:</p><p style="margin:0;">You are within your right to not accept any dog or person onto your property that is not registered with Sniffspace or listed on this booking.</p>'
          )) +
      supportText(replacements),
  };
};

const renderInvitation = (replacements) => ({
  title: "You are invited",
  preheader: fill("Join [DOG1] for a Sniffari at [SPACENAME].", replacements),
  bodyHtml:
    noticeCard(
      `<p style="margin:0;">${fill(
        "My Hooman has just booked me in for a play at [SPACENAME] and I'd love you to join in the fun.",
        replacements
      )}</p>`
    ) +
    `<p style="margin:0 0 16px;font-family:Arial, Helvetica, sans-serif;font-size:15px;line-height:1.55;color:#5f6673;">${fill(
      "All you need to do is click on the link and register [INVDOGNAME] if you need.",
      replacements
    )}</p>` +
    `<p style="margin:0 0 16px;font-family:Arial, Helvetica, sans-serif;font-size:15px;line-height:1.55;color:#5f6673;">Come and play with me and get 50% off your booking!</p>` +
    button(fillRaw("[INVITATIONLINK]", replacements), fillRaw("Join [DOG1] Sniffari", replacements)) +
    section("Message", fill("[MESSAGE]", replacements)),
});

const renderBookingEmail = ({
  templatePath,
  replacements = {},
  siteUrl,
  logoBaseUrl,
  meta = {},
} = {}) => {
  const templateKey = path.basename(templatePath || "", ".html");
  let content;

  if (
    templateKey === "guest-booking-cancellation" ||
    templateKey === "host-booking-cancellation" ||
    templateKey === "booking-cancel-admin"
  ) {
    content = renderCancellation(templateKey, replacements, meta);
  } else if (
    templateKey === "guest-booking-rescheduled" ||
    templateKey === "host-booking-rescheduled"
  ) {
    content = renderReschedule(templateKey, replacements);
  } else if (templateKey === "booking-invitation") {
    content = renderInvitation(replacements);
  }

  if (!content) return "";

  const resolvedSiteUrl = trimTrailingSlash(siteUrl || replacements["[HOME_URL]"]);
  // logoBaseUrl (from callers' getLogoUrl()) is already the COMPLETE,
  // self-hosted image URL — do not append the live-only path here too (that
  // was the bug: doubling /templates/front/images/main-logo.png onto an
  // already-full URL). Only the legacy replacements["[LOGO_URL]"] fallback
  // (a bare domain, from old callers) still needs the path appended.
  const logoUrl =
    logoBaseUrl ||
    (replacements["[LOGO_URL]"]
      ? `${trimTrailingSlash(replacements["[LOGO_URL]"])}/templates/front/images/main-logo.png`
      : resolvedSiteUrl);

  return renderEmailLayout({
    title: content.title,
    preheader: content.preheader,
    siteUrl: resolvedSiteUrl,
    logoUrl,
    bodyHtml: content.bodyHtml,
    footerHtml: signature,
  });
};

module.exports = { renderBookingEmail };
