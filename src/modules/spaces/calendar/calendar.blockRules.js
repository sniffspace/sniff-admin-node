// What a calendar save may not ADD to the list of blocks. The app's own validation (calendar/app/)
// checks each block by itself; these two rules need the whole list and what is already stored:
// a repeating block is one day of the week, never a range, and the same block is not listed twice.
// What an old site stored that way goes back as it is and never stops a save (BUG-2751).

const { timeLabel } = require("./calendar.presentation");

const REPEATS = "A repeating block is for one day of the week - choose a single date.";

/** Reads a stored or sent date as its day, "2027-03-01". */
const dayOf = (value) => String(value ?? "").slice(0, 10);

/**
 * Reads what a block covers.
 *
 * @param {object} entry - One block, as stored or as sent.
 * @returns {{first: string, last: string, repeats: boolean, key: string}} Its days, whether it repeats
 *   every week, and a key that two entries share only when they block the same thing.
 */
const blockOf = (entry) => {
  const ranged = Number(entry?.issingleday) === 0;
  const first = dayOf((ranged && entry?.start_date) || entry?.specialdate);
  const last = (ranged && dayOf(entry?.end_date)) || first;
  const repeats = String(entry?.allday ?? "").trim() === "2";
  const closed = Number(entry?.mark_as_close) === 1;
  const hours = closed ? ["", ""] : [timeLabel(entry?.start_time), timeLabel(entry?.end_time)];
  return { first, last, repeats, key: JSON.stringify([first, last, repeats, closed, ...hours]) };
};

/**
 * Finds the first block a save would add that it may not.
 *
 * @param {object[]} sent - The whole list the save would store.
 * @param {object[]} stored - The list as it is stored now; empty for a first calendar.
 * @returns {string|null} What to tell the admin, or null when the list can be stored.
 */
const refusedBlock = (sent, stored) => {
  const had = new Map();
  for (const entry of stored) {
    const { key } = blockOf(entry);
    had.set(key, (had.get(key) ?? 0) + 1);
  }
  const seen = new Map();
  for (const entry of sent) {
    const { key, first, last, repeats } = blockOf(entry);
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    const before = had.get(key) ?? 0;
    if (count > before && repeats && last !== first) return REPEATS;
    if (count > Math.max(before, 1)) return `The block on ${first.split("-").reverse().join("/")} is on the list twice. Remove one of them.`;
  }
  return null;
};

module.exports = { refusedBlock };
