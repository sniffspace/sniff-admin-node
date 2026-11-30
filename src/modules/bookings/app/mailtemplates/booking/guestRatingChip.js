"use strict";

// CHANGE-3109 (owner, 23 Nov 2026: "guest rating ... host ke emails me bhi", then "guest name ke
// baad hi review dikhao ... email me bhi") - the guest's average star rating as a small chip right
// after the guest's name in the emails a HOST receives: "Alex  [★ 4.7]", the same shape as the chip
// in the app's chat header and booking cards.
//
// `text` is what guestRatingSummary.service formatGuestRatingText() answers: "4.7 (3 reviews)",
// "0.0 (0 reviews)" for a guest nobody has reviewed yet (drawn with an empty, grey star), or "" -
// and "" draws nothing, so an email whose rating could not be read simply has no chip. Only digits
// and fixed words ever reach it; anything else is refused, and what is printed is escaped.
const { escapeHtml } = require("../shared/emailLayout");

const CHIP_STYLE =
  "display:inline-block;margin:0 0 0 8px;padding:1px 10px;border:1px solid #f0dca0;border-radius:999px;background:#fff8e6;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:20px;font-weight:400;color:#575855;white-space:nowrap;vertical-align:middle;";

function renderGuestRatingChip(text) {
  const value = String(text == null ? "" : text).trim();
  const rated = /^(\d\.\d) (\(\d+ reviews?\))$/.exec(value);
  if (!rated) return "";
  const star =
    Number(rated[1]) > 0
      ? '<span style="color:#f5a623;">&#9733;</span>'
      : '<span style="color:#b7bcb4;">&#9734;</span>';
  // Owner, 23 Nov 2026: "email me bhi review count nhi dikhana hai" - the chip shows the star and
  // the average only, as in the app. The number of reviews is the chip's tooltip (shown by mail
  // programs that have a mouse), the email's counterpart of the app's hover.
  const reviews = rated[2].slice(1, -1);
  return `<span title="${escapeHtml(reviews)}" style="${CHIP_STYLE}">${star} <strong style="color:#182033;">${escapeHtml(
    rated[1]
  )}</strong></span>`;
}

module.exports = { renderGuestRatingChip };
