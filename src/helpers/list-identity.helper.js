// How a list or a filter picker shows its people once the session has entered its access code (owner, 4 Dec 2026:
// "Real details are shown" outside a record's own page too - lists and the filters - until the window ends; this
// replaces CHANGE-3197, when lists stayed masked). identity.forList answers the people read in this window at once
// and the rest as PENDING while they are read; a pending person - and everyone, when the sign-in service cannot be
// read - shows the masked copies kept on the row, never a half-blank name. Exports stay masked: a downloaded file
// cannot expire with the window.

/**
 * Whether one person on a list shows real details now.
 *
 * @param {boolean} revealed - The session has entered its access code.
 * @param {{ok: boolean, pending?: Set<number>}|null} lookup - identity.forList's answer for the page.
 * @param {number|string} id - The person.
 * @returns {boolean} True when the person's real details - or the answer that the service does not know them - are in hand.
 */
const showsReal = (revealed, lookup, id) => Boolean(revealed && lookup && lookup.ok && !(lookup.pending && lookup.pending.has(Number(id))));

/**
 * Whether one person on a list is still being read (shown masked for a moment).
 *
 * @param {boolean} revealed - The session has entered its access code.
 * @param {{ok: boolean, pending?: Set<number>}|null} lookup - identity.forList's answer for the page.
 * @param {number|string} id - The person.
 * @returns {boolean} True while the person's real details are being read.
 */
const isPending = (revealed, lookup, id) => Boolean(revealed && lookup && lookup.ok && lookup.pending && lookup.pending.has(Number(id)));

/**
 * The fields every list answer carries about real details.
 *
 * @param {boolean} revealed - The session has entered its access code.
 * @param {object|null} lookup - identity.forList's answer for the page.
 * @returns {{identity_revealed: boolean, identity_pending: number}} identity_pending counts the people still being
 *   read: while it is above 0 the screen asks for the same page again a moment later.
 */
const listIdentity = (revealed, lookup) => ({
  identity_revealed: Boolean(revealed),
  identity_pending: revealed && lookup && lookup.ok && lookup.pending ? lookup.pending.size : 0,
});

/**
 * What a list says when real details could not be read for its people; null when there is nothing to say.
 *
 * @param {boolean} revealed - The session has entered its access code.
 * @param {object|null} lookup - identity.forList's answer for the page.
 * @returns {string|null} A plain sentence for the admin, or null.
 */
const listIdentityNotice = (revealed, lookup) => {
  /* "locked": the window ended between the route's check and the read - the list is simply masked again. */
  if (!revealed || !lookup || (!lookup.ok && lookup.reason === "locked")) return null;
  if (!lookup.ok && lookup.reason === "access_ended") return "Your access code has ended, so masked details are shown. Enter the code again to see real details.";
  if (!lookup.ok) return "Real details could not be loaded from the sign-in service right now, so masked copies are shown.";
  return lookup.unavailable ? "Some real details could not be loaded from the sign-in service right now, so masked copies are shown for those." : null;
};

module.exports = { showsReal, isPending, listIdentity, listIdentityNotice };
