// A host's bank account on the payout screens: whether its details count as "updated", and the masked copy that
// may be shown without the access code.
const { wallClock, siteNow, SITE_ZONE } = require("../../helpers/clock.helper");
const { isoOf } = require("./finance.helper");

const DAY_MS = 24 * 3600 * 1000;
/* Two stamps taken one after the other may fall either side of a second. */
const SAME_MOMENT_MS = 2000;

/** The digits of a "YYYY-MM-DD HH:mm:ss" text read as UTC, in milliseconds. */
const wallMs = (text) => Date.parse(`${text.replace(" ", "T")}Z`);

/**
 * One calendar month later, as MySQL's TIMESTAMPADD(MONTH, 1, …) counts it: the same day and time next month, or
 * that month's last day when it has no such day (31 January gives 28 February).
 *
 * @param {number} ms - The moment, in milliseconds.
 * @returns {number} The moment one month later, in milliseconds.
 */
const addMonth = (ms) => {
  const d = new Date(ms);
  const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
  const lastDay = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  next.setUTCDate(Math.min(d.getUTCDate(), lastDay));
  return next.getTime();
};

/**
 * Whether a host's bank details count as updated, by the old admin's rule (mod_admintransaction/model/
 * hosttransaction.php): the account was changed after it was made, and the change is at most one calendar month
 * old. The old page compared the two stored dates as they stand, which holds for the old site (both stamped on the
 * site's clock). The app stamps a new account's created_date in UTC and its updated_date on the site's clock, so
 * those two differ by the Sydney offset although nothing was changed: that pair is one moment, not an update.
 *
 * @param {Date|string|null|undefined} created - created_date as stored.
 * @param {Date|string|null|undefined} updated - updated_date as stored.
 * @param {Date} [now] - The moment to judge at.
 * @returns {{changed: boolean, changed_at: string|null}} changed_at is the stored update stamp (site clock).
 */
const bankChange = (created, updated, now = new Date()) => {
  const createdIso = isoOf(created);
  const updatedIso = isoOf(updated);
  const unchanged = { changed: false, changed_at: null };
  if (!createdIso || !updatedIso) return unchanged;
  const madeAt = Date.parse(createdIso);
  const changedAt = Date.parse(updatedIso);
  if (madeAt === changedAt) return unchanged;
  /* Made in the app: created_date is the real moment, updated_date the same moment on the site's clock. */
  if (Math.abs(wallMs(wallClock(new Date(madeAt), SITE_ZONE)) - changedAt) <= SAME_MOMENT_MS) return unchanged;
  const today = wallMs(siteNow(now));
  /* The old page also asked for "now" to be after the change; a stamp slightly ahead of this clock is still a change. */
  if (today > addMonth(changedAt) || changedAt - today > DAY_MS) return unchanged;
  return { changed: true, changed_at: updatedIso };
};

/** A short, plain text from a stored value; anything else is nothing. */
const textOf = (value) => (typeof value === "string" || typeof value === "number" ? String(value).trim().slice(0, 80) : "");

/**
 * The bank details that may be shown without the access code, from the account's stored masked copy
 * (dtm_customer_withdraw_methods.display_data): the bank's name as stored, the BSB with its last two digits
 * hidden, and only the last three digits of the account number (client, 22 Dec 2026).
 *
 * @param {object|string|Buffer|null|undefined} display - display_data as the database gives it.
 * @returns {{bank_name: string, bsb: string, account_ending: string}|null} Null when there is nothing readable.
 */
const maskedBank = (display) => {
  let stored = Buffer.isBuffer(display) ? display.toString("utf8") : display;
  if (typeof stored === "string") {
    try {
      stored = JSON.parse(stored);
    } catch {
      return null;
    }
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  const bsbDigits = textOf(stored.bsb_code).replace(/\D/g, "");
  const masked = {
    bank_name: textOf(stored.bank_name),
    /* Never more than the first four digits, whatever the copy holds. */
    bsb: bsbDigits ? `${bsbDigits.slice(0, 4)}**` : "",
    account_ending: textOf(stored.account_number).replace(/\D/g, "").slice(-3),
  };
  return masked.bank_name || masked.bsb || masked.account_ending ? masked : null;
};

module.exports = { bankChange, maskedBank, addMonth };
