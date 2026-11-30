const trimTrailingSlash = (value) => String(value || "").trim().replace(/\/+$/, "");

// NOTE: BACKEND_BASE_URL is the API server's OWN address (see src/server.js —
// it's what the Node process listens on, e.g. https://apidev.sniffspace.com.au:5050)
// and must never be used as the app/site URL for links inside emails — that was a
// bug (BUG-461): gift-card "view & print" links were resolving to the API host
// instead of the app. FRONTEND_BASE_URL is the actual app URL and must be
// checked first.
//
// CHANGE-1660 — owner instruction: SNIFFSPACE_SITE_URL and REVIEW_LINK_BASE_URL
// are retired; FRONTEND_BASE_URL is the single site-URL variable everywhere in
// this app (it was already the one every other email link and the app itself
// use — see BUG-546). CHANGE-1669 — the FRONTEND_URL legacy fallback is retired
// too: FRONTEND_BASE_URL, then the API's own address as the last resort.
// CHANGE-1680 (A6) - env only, no address in code: FRONTEND_BASE_URL, else the
// API's own address; "" when neither is set (the preflight FAILs on that).
const getSiteUrl = () =>
  trimTrailingSlash(process.env.FRONTEND_BASE_URL || process.env.BACKEND_BASE_URL || "");

// The logo image is self-hosted by THIS app (media/branding/email-logo-v2.png,
// served via the existing "/media" static mount in bootstrap/app.js) — never
// the live PHP site. BUG (found 2026-07-28, right after BUG-461): this used
// to build the logo URL from getSiteUrl() + a path that only exists on
// live's own file structure, so every email's logo went missing/broken the
// moment getSiteUrl() correctly started pointing at the app instead of
// accidentally falling back to the live domain. Pointing at live was
// considered and rejected (owner instruction, 2026-07-28): live is expected
// to be decommissioned/scraped soon, which would take the image down with
// it — the file must live in this app's own repo so it survives that.
// BACKEND_BASE_URL (the API's own address, e.g. https://apidev.sniffspace.com.au:5050
// — see src/server.js) is the correct base here, unlike for getSiteUrl():
// this is a static asset the email client fetches directly, not a
// user-facing link, and only the API server actually serves it.
// Opaque email-only copy preserves the brand on white and avoids transparency artefacts.
const LOGO_PATH = "/media/branding/email-logo-v2.png";
// CHANGE-2036 - the decoration was a 1.9 MB PNG (1595 px) fetched by every gift-card
// email; the email column is ~600 px. Same picture, 1200 px, JPEG: 71 KB. The PNG
// stays on disk (nothing is deleted); only the address the emails use changed.
const GIFT_CARD_DECORATION_PATH = "/media/branding/gift-card-approved-decoration.jpg";

// CHANGE-1661 — BASE_URL retired (owner instruction); BACKEND_BASE_URL is the
// single "this API's own address" variable now.
const getApiBaseUrl = () => trimTrailingSlash(process.env.BACKEND_BASE_URL || "");

// CHANGE-1662 — SNIFFSPACE_EMAIL_LOGO_URL / OTP_MAIL_LOGO_URL / BOOKING_INVITATION_LOGO_URL
// retired (owner instruction); EMAIL_LOGO_URL is the single logo-override variable
// used by every email now.
const getLogoUrl = () => {
  const explicitLogoUrl = String(process.env.EMAIL_LOGO_URL || "").trim();

  if (explicitLogoUrl) {
    try {
      const configured = new URL(explicitLogoUrl, getApiBaseUrl());
      const api = new URL(getApiBaseUrl());
      const legacyPaths = ["/media/app-images/main-logo.webp", "/media/branding/main-logo.png"];
      if (configured.origin === api.origin && legacyPaths.includes(configured.pathname)) {
        return `${getApiBaseUrl()}${LOGO_PATH}`;
      }
    } catch {
      // Preserve custom deployment overrides.
    }
    return explicitLogoUrl;
  }

  return `${getApiBaseUrl()}${LOGO_PATH}`;
};

const getGiftCardDecorationUrl = () =>
  `${getApiBaseUrl()}${GIFT_CARD_DECORATION_PATH}`;

// CHANGE-1673 — owner instruction: the support address and the support page
// come from .env ONLY (SUPPORT_EMAIL / SUPPORT_URL). No address is written into
// the code any more; an unset value is empty and the go-live preflight FAILs on it.
const getSupportEmail = () => String(process.env.SUPPORT_EMAIL || "").trim();

// BUG-2336 — SUPPORT_EMAIL is marked [REQUIRED] in the env template but is NOT
// in the startup validator's required list, so the server boots without it and
// `getSupportEmail()` returns "". Five push crons interpolate it straight into
// the owner's exact spec copy, which then reads "…reach out to  for any help."
// — a sentence with a hole in it, delivered to a real phone.
//
// The spec wording is untouched whenever the address exists; this only decides
// what happens when it does not. It drops the support clause rather than
// inventing an address or leaving a gap: a message may say less, never
// something that is not true (BUG-1987's rule).
const withSupportEmail = (withAddress, withoutAddress) => {
  const support = getSupportEmail();
  return support ? withAddress(support) : withoutAddress;
};

// CHANGE-1234 — owner instruction (2026-08-25): EVERY support link, in every
// email and everywhere else, must point at the live support page
// `https://www.sniffspace.com.au/support`.
//
// This deliberately supersedes BUG-911/BUG-912, which had pointed support
// links at `${siteUrl}/contact-customer-service` because `/support` is not a
// route in THIS app. That reasoning still holds for the app's own in-app
// navigation — but the owner wants the emails to send people to the live
// site's support page, which is an absolute destination and must NOT follow
// the environment's own site URL (a dev/staging host has no support page).
// CHANGE-1673 — the address itself lives in .env as SUPPORT_URL (owner
// instruction: env-managed, never written into the code).
const getSupportUrl = () =>
  String(process.env.SUPPORT_URL || "")
    .trim()
    .replace(/\/+$/, "");

const emailTheme = {
  brandName: "Sniffspace",
  supportEmail: getSupportEmail(),
  colors: {
    page: "#f4f8f0",
    card: "#ffffff",
    primary: "#65b32e",
    primaryDark: "#4f8f25",
    text: "#182033",
    muted: "#5f6673",
    border: "#dce8d5",
    softGreen: "#edf8e8",
    softRed: "#fff1f1",
    red: "#d92d20",
  },
  fontFamily: "Arial, Helvetica, sans-serif",
  logoUrl: getLogoUrl(),
  giftCardDecorationUrl: getGiftCardDecorationUrl(),
  siteUrl: getSiteUrl(),
  supportUrl: getSupportUrl(),
};

module.exports = {
  emailTheme,
  getGiftCardDecorationUrl,
  getLogoUrl,
  getSiteUrl,
  getSupportEmail,
  withSupportEmail,
  getSupportUrl,
};
