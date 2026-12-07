// The real moment a money-ledger line was written (dtm_dog_transaction / dtm_transaction.created_date).
//
// created_date is a TIMESTAMP with two writers, told apart by the line's own visit day (booking_date, also a
// TIMESTAMP). Proven read-only on the live copy, 4 Dec 2026:
// - the new app stores the real moment (new Date() on a "+00:00" connection) and the visit day at 00:00 UTC
//   (1,843 of 1,843 booking payments since 1 Oct 2026 sit on the same minute as the booking's "Booked" time);
// - the old site stored the UTC clock (gmdate) through a MySQL session on Sydney time, so the moment held is 10 h
//   (AEST) or 11 h (AEDT) early, and it stored the visit day as Sydney midnight (2,358 of 2,359 such rows).
// Read on that Sydney session, an old-site value gives back the UTC clock it was written with - which is how the old
// site reads it - so its Sydney wall clock, taken as UTC, is the real moment.
const { storedInstant, siteWallOf } = require("./clock.helper");

/**
 * Whether a stored visit day is the old site's mark: midnight on Sydney's clock (never 00:00 UTC, which is the app's).
 *
 * @param {Date|null} visit - The visit day as the instant it holds.
 * @returns {boolean} True for an old-site line.
 */
const oldSiteVisit = (visit) => Boolean(visit) && siteWallOf(visit).endsWith(" 00:00:00");

/**
 * The real moment of a money-ledger line, given its created_date and its visit day.
 *
 * A line without a readable visit day, or with any other mark, is kept as stored: nothing proves which writer it had.
 * Exact except within the one hour a year that does not exist on Sydney's clock (the October change).
 *
 * @param {Date|string|null|undefined} created - created_date as read on the "+00:00" connection.
 * @param {Date|string|null|undefined} visit - booking_date of the same line, read the same way.
 * @returns {Date|null} The real moment; null when created_date holds none.
 */
const ledgerInstant = (created, visit) => {
  const at = storedInstant(created);
  if (!at || !oldSiteVisit(storedInstant(visit))) return at;
  return new Date(`${siteWallOf(at).replace(" ", "T")}Z`);
};

module.exports = { ledgerInstant };
