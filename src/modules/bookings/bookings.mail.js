// The emails an admin cancellation sends: the app's own three (the guest, the
// host, the admin list) and - when a friend's booking is cancelled on its own -
// the app's note to the friend who invited them. The bodies are the app's,
// rendered by its copied renderers (app/mailtemplates, pinned to sniff-node by
// test), with these differences:
//   - the guest's "Credit details" card shows only what this cancellation really
//     credited (wallet + gift card, owner 8 Dec 2026: no mismatch); when part was
//     credited before, the card would not add up, so a plain sentence with the
//     exact amounts is used instead; with nothing credited there is no card;
//   - the admin's own message is added above the support line.
// Every send asks the kill-switch first and a send that fails never fails the
// cancellation (it has already happened). Push is not sent: the admin has no
// push channel.
const path = require("path");
const { sequelize } = require("../../bootstrap/database");
const guard = require("../../services/send-guard.service");
const laravel = require("../../services/laravel.service");
const { identity } = require("../../services/identity.service");
const { renderBookingEmail } = require("./app/mailtemplates/emailChange/bookingEmail");
const { invitationCancelledTemplate } = require("./app/mailtemplates/booking/invitation-cancelled");
const { escapeHtml } = require("./app/mailtemplates/shared/emailLayout");
const { formatDiscountBreakdownLabel } = require("./app/mailtemplates/booking/priceLabelHelpers");
const { getSiteUrl, getLogoUrl, getSupportUrl } = require("./app/mailtemplates/shared/emailTheme");
const rules = require("./app/cancelRules");

const TEMPLATES = path.join(__dirname, "app/mailtemplates/emailChange");
const GUEST_TEMPLATE = path.join(TEMPLATES, "guest-booking-cancellation.html");
const HOST_TEMPLATE = path.join(TEMPLATES, "host-booking-cancellation.html");
const ADMIN_TEMPLATE = path.join(TEMPLATES, "booking-cancel-admin.html");

/* The app's support line (bookingEmail.js supportText): the admin's message goes just above it. */
const SUPPORT_MARK = '<p style="margin:0;font-family:Arial, Helvetica, sans-serif;font-size:14px;line-height:1.55;color:#5f6673;">If you need help';

/** The admin's message in the app's own green notice card (bookingEmail.js noticeCard). */
const messageCard = (text) => `
  <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:separate;border-spacing:0;margin:0 0 18px;background:#edf8e8;border:1px solid #65b32e;border-radius:8px;">
    <tr>
      <td style="padding:18px 20px;font-family:Arial, Helvetica, sans-serif;font-size:15px;line-height:1.55;color:#182033;"><p style="margin:0 0 6px;font-weight:700;">A message from Sniffspace</p><p style="margin:0;">${escapeHtml(text).replace(/\r?\n/g, "<br>")}</p></td>
    </tr>
  </table>`;

/** Puts the admin's message above the support line; reports when it could not be placed. */
const withMessage = (html, text) => {
  const message = String(text || "").trim();
  if (!message) return { html, placed: true };
  const at = html.indexOf(SUPPORT_MARK);
  if (at < 0) return { html, placed: false };
  return { html: `${html.slice(0, at)}${messageCard(message)}${html.slice(at)}`, placed: true };
};

const money = (value) => Number(value || 0).toFixed(2);
const dollars = (c) => `$${(c / 100).toFixed(2)}`;

/**
 * The discount lines of the guest's credit card, as the app builds them (bookingMail.service
 * getDiscountEmailInfo + priceLabelHelpers): a coupon is a minus row so cost - fee - coupon =
 * credit; a gift card gets the app's "goes back onto the gift card" note. None without a discount.
 *
 * @param {object} b - The booking row.
 * @returns {{discountLabel: string, discountAmount: string, discountType: string}}
 */
const discountMeta = (b) => {
  const amount = Number(b.discountamout || 0);
  if (!Number(b.discount_id || 0) || !(amount > 0)) return { discountLabel: "", discountAmount: "", discountType: "" };
  const raw = String(b.discount ?? "").trim();
  const liveLabel = String(b.coupen_type ?? "").trim() !== "1" ? `${raw}% discount` : `$${raw} flat discount`;
  return {
    discountLabel: formatDiscountBreakdownLabel({ title: String(b.discount_title || "").trim(), type: String(b.discount_type || "").trim(), discountLabel: liveLabel }),
    discountAmount: `$${amount.toFixed(2)}`,
    discountType: String(b.discount_type || "").trim(),
  };
};

/**
 * The plain sentence for a credit that is not the whole refund (part was credited earlier).
 *
 * @param {number} walletCents - Credited to the wallet now.
 * @param {number} giftCents - Put back onto the gift card now.
 * @returns {string} Empty when nothing was credited now.
 */
const creditSentence = (walletCents, giftCents) => {
  const wallet = walletCents > 0 ? `added ${dollars(walletCents)} to your Sniffspace wallet` : "";
  const card = giftCents > 0 ? `put ${dollars(giftCents)} back onto your gift card` : "";
  const done = [wallet, card].filter(Boolean).join(" and ");
  return done ? `For this cancelled booking we have ${done}.` : "";
};

/* The admin copy goes to the site's enquiry list (dtm_configuration enquiry_emails), as in the app. */
const adminList = async () => {
  try {
    const [[row]] = await sequelize.query("SELECT config_value FROM dtm_configuration WHERE config_key = 'enquiry_emails' ORDER BY id DESC LIMIT 1");
    const raw = String((row && row.config_value) || process.env.ADMIN_EMAIL || "").trim();
    return [...new Set(raw.split(/[,;\s]+/).map((v) => v.trim()).filter((v) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)))];
  } catch {
    return [];
  }
};

const send = async (recipient, to, subject, html) => {
  if (!to || (Array.isArray(to) && !to.length)) return { recipient, sent: false, skipped: true, reason: "no email address on file" };
  if (guard.isBlocked()) {
    console.warn(`[send blocked] booking cancellation email to the ${recipient} was not sent (SNIFFSPACE_BLOCK_ALL_SENDS)`);
    return { recipient, sent: false, blocked: true };
  }
  try {
    const result = await laravel.sendEmail({ to, subject, html });
    return { recipient, sent: Boolean(result && result.sent), ...(result && result.sent ? {} : { reason: (result && result.reason) || "not sent" }) };
  } catch (error) {
    console.error(`[booking-cancel] email to the ${recipient} failed:`, error && error.message);
    return { recipient, sent: false, reason: "the email service did not answer" };
  }
};

const EVERYONE = Object.freeze(["guest", "host", "admin list", "inviter"]);

/**
 * The messages for one admin cancellation (every booking it cancelled).
 * @param {{targets: object[], side: "guest"|"host", message: string, admin: {name: string}, recipients?: string[]}} input
 *   targets: the cancelled bookings, the one the admin opened first; each may carry `credit_cents`
 *   (credited to the wallet now), `gift_card_cents` (put back onto the card now) and
 *   `full_credit_cents` (the booking's whole refund), which the guest's email then states.
 *   recipients: who is written to - any of "guest", "host", "admin list", "inviter" (all by default).
 * @returns {Promise<object[]>} one outcome per booking and recipient
 */
const sendCancellationEmails = async ({ targets, side, message, admin, recipients = EVERYONE }) => {
  const wants = (who) => recipients.includes(who);
  const people = [...new Set(targets.flatMap((t) => [t.booking.user_id, t.booking.space_owner_id]).map(Number).filter(Boolean))];
  const primary = targets[0] && targets[0].booking;
  const inviterId = wants("inviter") && primary && rules.getValidBookingRefId(primary) ? Number(primary.parent_user_id || 0) : 0;
  let lookup = { ok: false };
  try {
    lookup = await identity.lookup(inviterId ? [...people, inviterId] : people, { exact: true });
  } catch {
    lookup = { ok: false };
  }
  const real = (id) => (lookup.ok ? lookup.byId.get(Number(id)) : null);
  const nameOf = (id, first) => [String(first || "").trim(), real(id) && real(id).lastname].filter(Boolean).join(" ");
  const homeUrl = getSiteUrl();
  const logoUrl = getLogoUrl();
  const supportUrl = getSupportUrl();
  const admins = wants("admin list") ? await adminList() : [];
  const outcomes = [];

  for (const t of targets) {
    const b = t.booking;
    const guestName = nameOf(b.user_id, b.guest_firstname || b.user_name) || "Guest";
    const guestEmail = (real(b.user_id) && real(b.user_id).email) || "";
    const hostEmail = (real(b.space_owner_id) && real(b.space_owner_id).email) || "";

    /* The credit card appears only when this cancellation really gave the whole refund back (wallet
       + card): then cost - fee - coupon = credit, line by line. A part credit gets a plain sentence;
       a guest who received nothing never reads about a credit. */
    const walletCents = Math.max(0, Number(t.credit_cents || 0));
    const giftCents = Math.max(0, Number(t.gift_card_cents || 0));
    const whole = walletCents + giftCents > 0 && walletCents + giftCents === Number(t.full_credit_cents || 0);
    const credit = whole ? (walletCents + giftCents) / 100 : 0;
    const guestNote = whole ? "" : creditSentence(walletCents, giftCents);
    const guestHtml = renderBookingEmail({
      templatePath: GUEST_TEMPLATE,
      replacements: {
        "[HOME_URL]": homeUrl,
        "[LOGO_URL]": logoUrl,
        "[BOOKINGNUMBER]": b.booking_id,
        "[ADDRESS]": b.space_address || b.space_name || "",
        "[BOOKINGDATETIME]": rules.buildBookingDateTimeLabel(b.booking_date, b.checkin_time, b.checkout_time),
        "[AMOUNT]": money(credit),
        "[SUBTOTAL]": money(b.sub_total),
        "[SERVICEFEE]": money(b.service_fee),
        "[TOTAL]": money(credit),
        "[SUPPORTURL]": supportUrl,
      },
      siteUrl: homeUrl,
      logoBaseUrl: logoUrl,
      meta: { refundAmount: credit, ...(whole ? discountMeta(b) : {}) },
    });
    const hostHtml = renderBookingEmail({
      templatePath: HOST_TEMPLATE,
      replacements: {
        "[HOME_URL]": homeUrl,
        "[LOGO_URL]": logoUrl,
        "[BOOKINGNUMBER]": b.booking_id,
        "[BOOKDATE]": rules.formatBookingDate(b.booking_date),
        "[BOOKTIME]": `${String(b.checkin_time || "").toLowerCase()} - ${String(b.checkout_time || "").toLowerCase()}`.trim(),
        "[GUESTNAME]": guestName,
        "[SUPPORTURL]": supportUrl,
      },
      siteUrl: homeUrl,
      logoBaseUrl: logoUrl,
    });
    const adminHtml = renderBookingEmail({
      templatePath: ADMIN_TEMPLATE,
      replacements: {
        "[HOME_URL]": homeUrl,
        "[LOGO_URL]": logoUrl,
        "[BOOKINGID]": b.booking_id,
        /* The app names the guest here; an admin cancellation says who really did it. */
        "[USERNAME]": `${admin.name || "an admin"} (admin, for the ${side})`,
        "[SPACE]": b.space_name || b.space_address || "",
      },
      siteUrl: homeUrl,
      logoBaseUrl: logoUrl,
    });

    const guestMail = withMessage(guestHtml, [guestNote, String(message || "").trim()].filter(Boolean).join("\n\n"));
    const hostMail = withMessage(hostHtml, message);
    if (wants("guest")) outcomes.push({ booking_id: b.booking_id, ...(await send("guest", guestEmail, `Cancel Booking #${b.booking_id}`, guestMail.html)), message_placed: guestMail.placed });
    if (wants("host")) outcomes.push({ booking_id: b.booking_id, ...(await send("host", hostEmail, `Cancel Booking #${b.booking_id}`, hostMail.html)), message_placed: hostMail.placed });
    if (wants("admin list")) outcomes.push({ booking_id: b.booking_id, ...(await send("admin list", admins, `Booking #${b.booking_id} has been cancelled `, adminHtml)) });
  }

  /* A friend's booking cancelled on its own: the app tells the friend who invited them (BUG-626). */
  if (inviterId) {
    const inviterEmail = (real(inviterId) && real(inviterId).email) || "";
    const friendName = nameOf(primary.user_id, primary.guest_firstname || primary.user_name) || "Your friend";
    const html = invitationCancelledTemplate({ siteUrl: homeUrl, logoUrl, friendName, bookingLabel: primary.booking_id });
    outcomes.push({ booking_id: primary.booking_id, ...(await send("inviter", inviterEmail, `Invitation booking #${primary.booking_id} has been cancelled`, html)) });
  }
  return outcomes;
};

module.exports = { sendCancellationEmails, withMessage, messageCard, SUPPORT_MARK, adminList };
