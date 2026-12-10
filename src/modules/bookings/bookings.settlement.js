const { sequelize } = require("../../bootstrap/database");
const { ledgerKey, hostEarnsCents } = require("./bookings.helper");
const rules = require("./app/cancelRules");

const { scopeHostRows, metadataOf, correctionOf } = require("./bookings.host-rows");

const cents = (value) => Math.round(Number(value || 0) * 100);
/* The app's money maths needs a visit that has not started; the admin's own choice (not the
   3-hour cut-off) decides whether a refund is given, so the rule is run on a far-future copy -
   the same device bookings.cancel.js decide() uses. */
const FAR_FUTURE = new Date("2999-12-31T00:00:00.000Z");

/**
 * What a cancellation gives back and takes back for one booking, in whole cents, by the app's
 * own rules (owner, 8 December 2026: no mismatch anywhere):
 *  - the guest: the app's buildBookingCancellationContext refund - what was really paid less the
 *    $1 fee; a coupon is never paid out as money (BUG-2068); a free booking gets nothing; a gift
 *    card's share goes back onto the card (BUG-932) and only the rest to the wallet;
 *  - the host: their share of the booking, the completion cron's own calculateHostTransaction
 *    (hostEarnsCents: total less the fee, the commission and any dog fee, less a coupon the host
 *    carries). The old 80% of sub_total - fee credited a coupon guest more than they paid and
 *    debited a liability-2 host up to twice what they earned.
 *
 * @param {object} booking - The dtm_booking row (the cancel module's COLUMNS).
 * @returns {{guest: number, wallet: number, giftCard: number, giftCardId: number, hostShare: number, hostDebit: number, hostCredit: number}}
 *   guest = wallet + giftCard; hostDebit and hostCredit are the share, before the ledger is read.
 */
function amounts(booking) {
  const context = rules.buildBookingCancellationContext({ ...booking, booking_date: FAR_FUTURE, checkin_time: "11:59 pm" }, 0, null, "0", true);
  const guest = context.errorMessage ? 0 : Math.max(0, cents(context.refundAmount));
  const giftCard = context.errorMessage || !context.isGiftCardBooking ? 0 : Math.min(guest, Math.max(0, cents(context.giftCardRefundAmount)));
  const hostShare = Math.max(0, hostEarnsCents(booking));
  return {
    guest,
    wallet: guest - giftCard,
    giftCard,
    giftCardId: giftCard > 0 || context.isGiftCardBooking ? Number(context.giftCardId || 0) : 0,
    hostShare,
    hostDebit: hostShare,
    hostCredit: hostShare,
  };
}

/**
 * What the host still holds from this visit's credits: every credit row (completion, an admin's
 * own) less any credit reversed in Finance, a corrected credit counted at its corrected amount.
 * Refund debits and their reversals are left to hostDebited(); a row whose visit cannot be
 * confirmed is never counted, so the host is never charged for money that may be another visit's.
 *
 * @param {object[]} rows - The visit's host ledger rows (hostRows()).
 * @returns {number} Cents, never negative.
 */
function hostReceived(rows) {
  const creditRows = new Set();
  let held = 0;
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    if (row.ownership_unconfirmed) continue;
    const original = Number(correctionOf(row.description));
    if (original) {
      if (!creditRows.has(original)) continue;
      if (row.type === "d") held -= cents(row.amount);
      else { held += cents(row.amount); creditRows.add(Number(row.id)); }
      continue;
    }
    if (row.type === "c") { held += cents(row.amount); creditRows.add(Number(row.id)); }
  }
  return Math.max(0, held);
}

/* Statuses whose visit the completion cron may have paid: completed, or cancelled after it. A
   pending or upcoming visit has not been completed, so it has no completion credit to claim. */
const NOT_YET_COMPLETED = new Set(["0", "1"]);
/* Said wherever a shared friend code's completion credit cannot be placed on one visit. */
const COMPLETION_UNCLEAR = "The host's completion credit under this shared friend code cannot be matched to this visit. Settle the host side by hand.";

/**
 * Gives a visit under a shared friend code the completion credit the cron paid for it. The cron
 * writes "Booking id <code> Completed" once per visit, worded the same for every visit of the
 * code, so scopeHostRows cannot place them and leaves them unconfirmed; skipping them made a
 * paid friend's host look unpaid (owner, 8 December 2026: no mismatch anywhere). The amount
 * places them: a credit is this visit's when every completed visit of the code with this visit's
 * share has exactly one credit of that amount, the visits and credits paired in row order (the
 * order the cron wrote them). When a credit might be this visit's but cannot be told apart, the
 * rows are marked completion_unclear and a person settles the host side; never a quiet $0.
 *
 * @param {object[]} rows - The visit's host rows after scopeHostRows().
 * @param {object} booking - The visit being settled.
 * @param {object[]} visits - Every visit with the same code and host, this one included.
 * @returns {object[]} The rows, this visit's completion credit and its corrections confirmed.
 */
function claimCompletionCredits(rows, booking, visits) {
  const code = String(booking.booking_id || "").trim();
  const completion = `Booking id ${code} Completed`;
  const open = rows.filter(row => row.ownership_unconfirmed && row.type === "c" && row.description === completion).sort((a, b) => a.id - b.id);
  if (!code || !open.length || NOT_YET_COMPLETED.has(String(booking.booking_status))) return rows;
  const shareOf = visit => Math.max(0, hostEarnsCents(visit));
  const share = shareOf(booking);
  const done = visits.filter(visit => !NOT_YET_COMPLETED.has(String(visit.booking_status)));
  const peers = done.filter(visit => shareOf(visit) === share).sort((a, b) => a.id - b.id);
  const paid = open.filter(row => cents(row.amount) === share);
  const strays = open.filter(row => !done.some(visit => shareOf(visit) === cents(row.amount)));
  const place = peers.findIndex(visit => Number(visit.id) === Number(booking.id));
  if (place < 0 || strays.length || (paid.length && paid.length !== peers.length)) {
    const unclear = strays.length > 0 || paid.length > 0;
    return unclear ? rows.map(row => (open.includes(row) ? { ...row, completion_unclear: true } : row)) : rows;
  }
  if (!paid.length) return rows;
  const claimed = new Set([Number(paid[place].id)]);
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    const original = Number(correctionOf(row.description));
    if (original && claimed.has(original)) claimed.add(Number(row.id));
  }
  return rows.map(row => {
    if (!claimed.has(Number(row.id))) return row;
    const { ownership_unconfirmed, ...mine } = row;
    return mine;
  });
}

/**
 * The host debit still due: never more than their share, never more than they hold from the
 * visit (an upcoming booking has paid them nothing), less what was already taken back.
 *
 * @param {{share: number, held: number, debited: number}} input - Cents.
 * @returns {number} Cents, never negative.
 */
const hostDue = ({ share, held, debited }) => Math.max(0, Math.min(share, held) - debited);

/**
 * The gift card's side for this booking: what was already put back onto it for this visit, and
 * what the card shows as used (the most that can go back). No card row = null.
 *
 * @param {object} booking - The booking (its id and discount_id).
 * @param {object} [transaction] - The caller's transaction; the card is then locked.
 * @returns {Promise<{restored: number, used: number}|null>} Cents.
 */
async function giftCardState(booking, transaction) {
  const giftId = Number(booking.discount_id || 0);
  if (!giftId) return null;
  const options = { replacements: { giftId, visit: String(booking.id) }, transaction };
  const [[card]] = await sequelize.query(`SELECT g.used_balance FROM dtm_gift_card g WHERE g.id = :giftId${transaction ? " FOR UPDATE" : ""}`, options);
  if (!card) return null;
  /* The app (giftCardRefund.service) and the admin both write a put-back as a NEGATIVE used_amount
     whose description is the booking's row id. */
  const [[back]] = await sequelize.query(
    "SELECT COALESCE(SUM(-h.used_amount), 0) AS restored FROM dtm_gift_history h WHERE h.gift_id = :giftId AND h.description = :visit AND h.used_amount < 0",
    options,
  );
  return { restored: Math.max(0, cents(back && back.restored)), used: Math.max(0, cents(card.used_balance)) };
}

/** Reads prior guest credits and manual host adjustments for this booking under its ledger key. */
async function posted(booking, transaction) {
  const options = { replacements: { key: ledgerKey(booking), guest: booking.user_id, id: booking.id }, transaction };
  const [[candidateCredits], [events]] = await Promise.all([
    sequelize.query("SELECT t.id, t.type, t.amount, t.description FROM dtm_dog_transaction t WHERE t.booking_id = :key AND t.userid = :guest AND t.type = 'c' ORDER BY t.id DESC", options),
    sequelize.query("SELECT metadata FROM dtm_booking_logs WHERE booking_id = :id AND action IN ('REFUND_RECORDED', 'CREDIT_REVERSED', 'CANCELLED', 'CANCEL') ORDER BY id DESC", options),
  ]);
  // Checkout deposits are immediately spent on the booking. They did not refund the guest.
  const credits = candidateCredits.filter(row => !/\bdeposit\s*,?\s*receipt id\b/i.test(row.description || ""));
  const creditIds = new Set(credits.map(row => Number(row.id)));
  let guestEntry = false;
  let hostEntry = false;
  const hostDebits = new Set();
  const guestDebits = new Map();
  for (const row of events) {
    const item = metadataOf(row.metadata);
    if (item.side === "guest" && item.debit_row && creditIds.has(Number(item.credit_row))) {
      guestDebits.set(Number(item.debit_row), Number(item.amount_cents || 0));
    }
    if (item.side === "host" && item.credit_row && item.debit_row) hostDebits.add(Number(item.debit_row));
    for (const host of [item.host, item.host_entry]) {
      if (host?.type === "d" && host.row_id) hostDebits.add(Number(host.row_id));
    }
    guestEntry ||= Boolean(item?.guest?.row_id);
    hostEntry ||= Boolean(item?.host?.row_id);
  }
  const credited = credits.reduce((sum, row) => sum + cents(row.amount), 0);
  return { credits, credited, netCredited: Math.max(0, credited - [...guestDebits.values()].reduce((sum, n) => sum + n, 0)), guestEntry, hostEntry, hostDebits };
}

/** Reads host ledger rows belonging to this booking across its stored booking keys. */
async function hostRows(booking, transaction) {
  const key = String(ledgerKey(booking));
  const [rows] = await sequelize.query(
    "SELECT id, type, amount, description, booking_id, created_date FROM dtm_transaction WHERE userid = :owner AND booking_id IN (:keys) ORDER BY id DESC",
    { replacements: { owner: booking.space_owner_id, keys: [...new Set([key, String(booking.booking_id || key)])] }, transaction },
  );
  const scoped = await scopeHostRows(rows, { id: booking.id, key, code: booking.booking_id, owner: booking.space_owner_id }, transaction);
  const completion = `Booking id ${String(booking.booking_id || "").trim()} Completed`;
  if (!scoped.some(row => row.ownership_unconfirmed && row.type === "c" && row.description === completion)) return scoped;
  const [visits] = await sequelize.query(
    "SELECT b.id, b.booking_id, b.booking_status, b.total_price, b.service_fee, b.sniffspace_fee, b.dog_fee, b.discountamout, " +
    "b.discount_type, b.discount_id, b.discount_liability FROM dtm_booking b WHERE b.booking_id = :code AND b.space_owner_id = :owner ORDER BY b.id",
    { replacements: { code: booking.booking_id, owner: booking.space_owner_id }, transaction },
  );
  return claimCompletionCredits(scoped, booking, visits);
}

/** Totals the refund debits already posted for the host, including older manual refunds. */
function hostDebited(rows, prior) {
  const refundRows = new Set(prior.hostDebits);
  let total = 0;
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    if (row.ownership_unconfirmed) continue;
    const original = correctionOf(row.description);
    const identified = original ? refundRows.has(Number(original))
      : refundRows.has(Number(row.id)) || (row.type === "d" && /refund|debit.*booking.*cancel/i.test(row.description || ""));
    if (!identified) continue;
    refundRows.add(Number(row.id));
    total += (row.type === "d" ? 1 : -1) * cents(row.amount);
  }
  return Math.max(0, total);
}

module.exports = { amounts, posted, hostRows, hostDebited, hostReceived, hostDue, giftCardState, claimCompletionCredits, COMPLETION_UNCLEAR };
