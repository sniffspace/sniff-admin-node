const { emailTheme } = require("./emailTheme");

const escapeHtml = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const renderParagraph = (text, options = {}) => {
  const color = options.color || emailTheme.colors.text;
  const align = options.align || "left";
  const margin = options.margin || "0 0 16px";
  const fontSize = options.fontSize || "16px";
  const lineHeight = options.lineHeight || "1.55";

  return `<p style="margin:${margin};font-family:${emailTheme.fontFamily};font-size:${fontSize};line-height:${lineHeight};color:${color};text-align:${align};">${escapeHtml(text)}</p>`;
};

const renderCodeBlock = ({
  code,
  tone = "green",
  label = "",
  fontSize = "",
} = {}) => {
  const background =
    tone === "red" ? emailTheme.colors.softRed : emailTheme.colors.softGreen;
  const borderColor =
    tone === "red" ? emailTheme.colors.red : emailTheme.colors.primary;
  // BUG-819 — the 44px/6px sizing was built for 6-digit OTP codes; a 20-char
  // gift-card code ("SNIFF-XXXX-XXXX-XXXX") at that size is ~1000px wide and
  // broke out of the 600px card (wrapped mid-group / overflowed) in every
  // mail client. Long codes scale down and wrap only at their hyphens.
  const codeText = String(code ?? "");
  const isLongCode = codeText.length > 12;
  const resolvedFontSize = fontSize || (isLongCode ? "26px" : "44px");
  const letterSpacing = isLongCode ? "1px" : "6px";
  // Hyphenated long codes get a <wbr> after each hyphen so a narrow client
  // wraps BETWEEN groups, never inside one.
  const codeHtml = escapeHtml(codeText).replace(/-/g, "-<wbr>");

  return `
    <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="border-collapse:collapse;margin:4px 0 22px;">
      <tr>
        <td align="center" style="background:${background};border:1px solid ${borderColor};border-radius:8px;padding:28px 16px;">
          ${
            label
              ? `<div style="margin:0 0 10px;font-family:${emailTheme.fontFamily};font-size:14px;line-height:1.4;color:${emailTheme.colors.muted};text-transform:uppercase;letter-spacing:1px;">${escapeHtml(label)}</div>`
              : ""
          }
          <div style="font-family:${emailTheme.fontFamily};font-size:${resolvedFontSize};line-height:1.25;font-weight:700;letter-spacing:${letterSpacing};color:#000000;">${codeHtml}</div>
        </td>
      </tr>
    </table>`;
};

// BUG-911 — this paragraph hardcoded `https://www.sniffspace.com.au/support`
// directly in three gift-card templates. Two problems: (1) it bypassed
// `emailTheme.siteUrl` — the header logo link already routes through it
// (BUG-461's fix) — so on any environment where the app's real URL differs
// from the live domain (dev/staging, or after the domain cutover) this went
// to the wrong site; (2) even pointed at the right host, `/support` isn't a
// real page in this app — the app's actual support page lives at
// `/contact-customer-service` (see `app/contact-customer-service.tsx`, the
// same route the header/footer "Support" nav links use). Centralised here so
// every caller gets the same, correctly-resolved, actually-working link.
// CHANGE-1234 supersedes the BUG-911 note above for the SUPPORT half of this
// line only: the owner wants every support link to be the live support page
// (emailTheme.supportUrl). The site half still follows the environment's own
// resolved site URL, which is what BUG-461 fixed.
const renderSupportLine = () => {
  // CHANGE-1485 (owner, 2026-09-01, from a localhost:8081 screenshot): the
  // first, clickable half of this line used to be the ENVIRONMENT's own host,
  // so a dev/staging email read "localhost:8081/support" and linked there.
  // The whole visible text is now the live support destination itself - one
  // link, no environment host anywhere in the line.
  const safeSupportUrl = escapeHtml(emailTheme.supportUrl);
  const displaySupport = escapeHtml(emailTheme.supportUrl.replace(/^https?:\/\//, ""));

  return `<p style="margin:0;font-family:${emailTheme.fontFamily};font-size:15px;line-height:1.5;color:${emailTheme.colors.text};">Have questions? Contact us at <a href="${safeSupportUrl}" target="_blank" style="color:${emailTheme.colors.primary};text-decoration:none;">${displaySupport}</a></p>`;
};

// BUG-912 — the booking host/guest emails' "Have a question?" section had the
// identical hardcoded-live-domain-plus-nonexistent-/support-page bug as
// `renderSupportLine()` above, just in a different visual shape (a bold
// standalone "Sniffspace Support Team" link instead of an inline sentence).
// Same fix, same real destination.
// CHANGE-1234 — same owner instruction as renderSupportLine: this now points
// at the live support page instead of the environment's own site URL.
const renderSupportTeamLink = () => {
  const safeSupportUrl = escapeHtml(emailTheme.supportUrl);

  return `<p style="margin:0;font-family:${emailTheme.fontFamily};font-size:15px;line-height:1.5;color:${emailTheme.colors.text};"><a href="${safeSupportUrl}" target="_blank" style="color:${emailTheme.colors.primary};font-weight:700;text-decoration:none;">Sniffspace Support Team</a></p>`;
};

const renderEmailLayout = ({
  title,
  preheader = "",
  introHtml = "",
  bodyHtml = "",
  footerHtml = "",
  logoUrl = emailTheme.logoUrl,
  appName = emailTheme.brandName,
  siteUrl = emailTheme.siteUrl,
} = {}) => {
  const safeTitle = escapeHtml(title || appName);
  const safePreheader = escapeHtml(preheader || title || "");
  const safeLogoUrl = escapeHtml(logoUrl);
  const safeSiteUrl = escapeHtml(siteUrl);
  const safeAppName = escapeHtml(appName);

  return `<!DOCTYPE html>
<html>
  <head>
    <meta charset="UTF-8">
    <meta http-equiv="x-ua-compatible" content="IE=edge">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light">
    <meta name="supported-color-schemes" content="light">
    <title>${safeTitle}</title>
  </head>
  <body style="margin:0;padding:0;background:${emailTheme.colors.page};">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;line-height:1px;font-size:1px;">
      ${safePreheader}
    </div>
    <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;background:${emailTheme.colors.page};border-collapse:collapse;margin:0;padding:0;">
      <tr>
        <td align="center" style="padding:24px 12px;">
          <table class="email-shell" width="600" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;max-width:600px;table-layout:fixed;background:${emailTheme.colors.card};border-collapse:separate;border-spacing:0;border:1px solid ${emailTheme.colors.border};border-radius:12px;overflow:hidden;">
            <tr>
              <td align="center" style="padding:24px 24px 18px;background:${emailTheme.colors.card};border-bottom:1px solid ${emailTheme.colors.border};">
                <a href="${safeSiteUrl}" target="_blank" title="${safeAppName}" style="text-decoration:none;display:inline-block;">
                  <img src="${safeLogoUrl}" width="150" height="72" alt="${safeAppName}" title="${safeAppName}" style="display:block;width:150px;max-width:150px;height:auto;border:0;outline:none;text-decoration:none;">
                </a>
              </td>
            </tr>
            <tr>
              <td class="email-content" style="padding:34px 34px 26px;background:${emailTheme.colors.card};overflow-wrap:anywhere;word-break:break-word;">
                <h1 style="margin:0 0 16px;font-family:${emailTheme.fontFamily};font-size:32px;line-height:1.2;font-weight:700;color:${emailTheme.colors.text};text-align:left;">${safeTitle}</h1>
                ${introHtml}
                ${bodyHtml}
                ${
                  footerHtml ||
                  `<p style="margin:24px 0 0;font-family:${emailTheme.fontFamily};font-size:15px;line-height:1.5;color:${emailTheme.colors.muted};">Kind regards,<br><strong style="color:${emailTheme.colors.text};">The Sniffspace Team</strong></p>`
                }
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
};

module.exports = {
  escapeHtml,
  renderCodeBlock,
  renderEmailLayout,
  renderParagraph,
  renderSupportLine,
  renderSupportTeamLink,
};
