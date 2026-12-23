// Appends adjustments for the selected paid booking and any selected linked visits.
const { queries } = require("./bookings.queries");
const { priceSummary } = require("./bookings.pricesummary");
const { sequelize } = require("../../bootstrap/database");
const cancellation = require("./bookings.cancel");
const refunds = require("./bookings.refunds");
const lockHelper = require("../../helpers/lock.helper");
const log = require("../../helpers/log.helper");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const BUSY = "Someone else is changing this booking or one of its wallets right now. Please try again in a moment.";
const settlement = require("./bookings.settlement");
const ELIGIBLE = new Set(["1", "3", "4"]);
const ineligible = () => fail(409, "not_refundable", "This booking has no completed payment to adjust.");
const cents = (v) => (v === null || v === undefined || v === "" ? 0 : Math.round(Number(v) * 100));
const dollars = (c) => (c / 100).toFixed(2);
const moved = (side) => (side ? `${side.type === "c" ? "+" : "-"}$${dollars(side.amount_cents)}` : null);
const cardMoved = (card) => (card ? `, gift card +$${dollars(card.amount_cents)}` : "");

/** The guest's newest wallet balance, locked for this transaction. */
const guestBalance = async (userId, transaction) => {
  const [[last]] = await sequelize.query("SELECT t.balance FROM dtm_dog_transaction t WHERE t.userid = :userId ORDER BY t.id DESC LIMIT 1 FOR UPDATE", {
    replacements: { userId: Number(userId) },
    transaction,
  });
  return cents(last && last.balance);
};

/**
 * Appends the guest and host movements for the selected bookings.
 * @param {number} id
 * @param {{reason: string, entries: object}} body entries are keyed by booking row id, each
 *   { guest?: {amount_cents, direction, description}, host?: {amount_cents, direction, description},
 *     gift_card?: {amount_cents} } - gift_card puts the card's share back onto the card itself.
 */
const abort = response => { throw Object.assign(new Error("Refund refused"), { response }); };
const refundBooking = async (id, body, actor) => {
  const adminName = log.displayName(actor.user) || `Admin ${actor.id}`;

  const first = await cancellation.loadBooking(id);
  if (!first || Number(first.is_deleted)) return fail(404, "not_found", "That booking does not exist.");
  if (!ELIGIBLE.has(String(first.booking_status))) return ineligible();
  const rootId = Number(first.ref_id) > 0 && Number(first.ref_id) !== Number(first.id) ? Number(first.ref_id) : Number(first.id);

  const family = [first, ...(await cancellation.childrenOf(first, { includeCancelled: true }))];
  const wanted = family.filter((b) => body.entries && body.entries[String(b.id)]);
  if (wanted.length !== Object.keys(body.entries || {}).length) return fail(400, "validation", "One of the entries is for a different booking.");
  if (!wanted.length) return fail(400, "nothing_to_do", "Enter what the guest gets back, what the host is charged, or both.");

  /* The family lock first, then every wallet this action touches, sorted - the app's own order,
     so an admin refund and anything the app does to the same wallet wait for each other. */
  const walletKeys = new Set();
  for (const b of wanted) {
    const e = body.entries[String(b.id)];
    if (e.guest && e.guest.amount_cents > 0) walletKeys.add(`wallet:${Number(b.user_id)}`);
    if (e.host && e.host.amount_cents > 0) walletKeys.add(`wallet:host:${Number(b.space_owner_id)}`);
    if (e.gift_card) {
      const giftCardId = settlement.amounts(b).giftCardId;
      if (!giftCardId) return fail(400, "not_gift_card", `Booking #${String(b.booking_id || b.id)} was not paid with a gift card, so there is no card to put money back onto.`, { booking_id: Number(b.id), field: `entries.${b.id}.gift_card.amount_cents` });
      walletKeys.add(`giftcard:${giftCardId}`);
    }
  }
  const keys = [`booking-family:${rootId}`, ...[...walletKeys].sort()];

  const result = await lockHelper.withNamedLocks(keys, BUSY, async () =>
    sequelize.transaction(async (transaction) => {
      const written = [];
      const reviewedRows = new Map();
      for (const row of wanted) {
        const b = await cancellation.loadBooking(row.id, { transaction, lock: true });
        if (!b || Number(b.is_deleted)) abort(fail(404, "not_found", "That booking does not exist."));
        if (!ELIGIBLE.has(String(b.booking_status))) abort(ineligible());
        if (Number(b.user_id) !== Number(row.user_id) || Number(b.space_owner_id) !== Number(row.space_owner_id)) abort(fail(409, "changed", "The booking changed. Reopen the refund."));
        const e = body.entries[String(b.id)];
        const prior = await settlement.posted(b, transaction);
        for (const [side, entry] of Object.entries(e)) {
          if (entry.last_row_id === undefined) continue;
          const guest = side === "guest";
          const owner = Number(guest ? b.user_id : b.space_owner_id);
          const key = side + ":" + owner;
          if (!reviewedRows.has(key)) {
            const table = guest ? "dtm_dog_transaction" : "dtm_transaction";
            const [[latest]] = await sequelize.query("SELECT id FROM " + table + " WHERE userid = :owner ORDER BY id DESC LIMIT 1 FOR UPDATE", { replacements: { owner }, transaction });
            reviewedRows.set(key, Number(latest?.id || 0));
          }
          if (reviewedRows.get(key) !== entry.last_row_id) abort(fail(409, "ledger_changed", "The ledger has changed. Review the current balance before posting."));
        }
        if (e.guest && e.guest.last_row_id === undefined && (prior.guestEntry || prior.credits.length)) abort(fail(409, "already_recorded", "The guest wallet already has an entry for this booking. Review the wallet before another adjustment."));
        if (e.host && e.host.last_row_id === undefined && prior.hostEntry) abort(fail(409, "already_recorded", "The host adjustment is already recorded for this booking."));

        /*
         * The ceiling, enforced HERE and not only in the screen (owner decision, 27 November
         * 2026: every rule is the server's): a credit may not be more than the booking's own
         * total order value. That is what stops a slipped decimal point - 2250 typed for 22.50 -
         * from reaching a ledger, while still allowing every real request the owner collected,
         * including the one where the host carried the whole refund.
         */
        const paid = cancellation.paidSummary(b);
        const ceiling = Math.max(paid.paid_cents, 0);
        const code = String(b.booking_id || "").trim();
        for (const [who, sideEntry] of [["guest", e.guest], ["host", e.host]]) {
          if (!sideEntry) continue;
          /* Only a CREDIT is capped. Money going OUT is not: paying a wallet out to a bank can be
             more than this booking was worth, and live's own $1 fee refund deliberately went past
             the original booking value. Capping a debit
             here would refuse requests the team really makes. */
          if (sideEntry.direction === "c" && sideEntry.amount_cents > ceiling) {
            abort(fail(
              400,
              "amount_too_large",
              `The ${who}'s credit on booking #${code} cannot be more than what was paid for it, $${dollars(ceiling)}.`,
              { booking_id: Number(b.id), side: who, max_cents: ceiling },
            ));
          }
        }

        if (e.guest?.direction === "c" && prior.credited && e.guest.amount_cents > Math.max(0, ceiling - prior.netCredited)) {
          abort(fail(409, "already_recorded", "The credit would exceed the amount remaining on this booking."));
        }
        if (e.guest?.direction === "d" && prior.credits.length) {
          abort(fail(409, "select_credit", "Select the original credit to record a linked debit."));
        }
        const out = { id: Number(b.id), code, guest: null, host: null, gift_card: null };

        /* The card's share first, as the app does (BUG-932): never more than its share less what is
           already back on it, never more than the card shows as used. */
        if (e.gift_card) {
          const rule = settlement.amounts(b);
          const card = await settlement.giftCardState(b, transaction);
          if (!rule.giftCardId) abort(fail(400, "not_gift_card", `Booking #${code} was not paid with a gift card, so there is no card to put money back onto.`, { booking_id: Number(b.id), field: `entries.${b.id}.gift_card.amount_cents` }));
          if (!card) abort(fail(409, "gift_card_missing", `The gift card booking #${code} used no longer exists, so its share cannot be put back. Nothing was changed.`, { booking_id: Number(b.id) }));
          const most = Math.min(Math.max(0, rule.giftCard - card.restored), card.used);
          if (e.gift_card.amount_cents > most) {
            abort(fail(400, "amount_too_large", `Only $${dollars(most)} can go back onto the gift card for booking #${code}.`, { booking_id: Number(b.id), side: "gift_card", max_cents: most, field: `entries.${b.id}.gift_card.amount_cents` }));
          }
          const restored = await cancellation.restoreGiftCard({ booking: b, amountCents: e.gift_card.amount_cents, transaction });
          if (restored !== e.gift_card.amount_cents) throw new Error("The gift card share could not be put back.");
          out.gift_card = { id: rule.giftCardId, amount_cents: restored, used_before_cents: card.used, used_cents: card.used - restored };
        }

        if (e.guest && e.guest.amount_cents > 0) {
          const before = await guestBalance(b.user_id, transaction);
          // Reject an unfunded debit so the movement equals the change in balance.
          if (e.guest.direction === "d" && e.guest.amount_cents > before) abort(fail(400, "insufficient_balance", "The guest wallet has insufficient funds for this debit."));
          const balanceCents = e.guest.direction === "c" ? before + e.guest.amount_cents : before - e.guest.amount_cents;
          const rowId = await refunds.guestLedgerRow({
            booking: b,
            type: e.guest.direction,
            description: e.guest.description,
            amountCents: e.guest.amount_cents,
            balanceCents,
            transaction,
          });
          if (!rowId) throw new Error("The guest ledger entry could not be identified.");
          out.guest = { before_cents: before, row_id: rowId, type: e.guest.direction, amount_cents: e.guest.amount_cents, balance_cents: balanceCents, description: e.guest.description };
        }

        if (e.host && e.host.amount_cents > 0) {
          const hostReceipt = await cancellation.writeHostEntry({
            receipt: true,
            booking: b,
            entry: { type: e.host.direction, amount_cents: e.host.amount_cents, description: e.host.description },
            transaction,
          });
          if (!hostReceipt.row_id) throw new Error("The host ledger entry could not be identified.");
          out.host = { ...hostReceipt, type: e.host.direction, amount_cents: e.host.amount_cents, description: e.host.description };
        }

        await cancellation.writeBookingActivity({
          booking: b,
          action: "REFUND_RECORDED",
          summary: `${adminName} recorded a booking adjustment: guest ${moved(out.guest) || "untouched"}, host ${moved(out.host) || "untouched"}${cardMoved(out.gift_card)}.`,
          changes: null,
          metadata: { by: "admin", admin_id: actor.id, admin_name: adminName, reason: body.reason, guest: out.guest, host: out.host, gift_card: out.gift_card },
          transaction,
        });
        written.push(out);
      }
      return ok(written.length === 1 ? "The refund is recorded." : `The refund is recorded for ${written.length} bookings.`, "refund_recorded", { bookings: written });
    }),
  ).catch(error => { if (error.response) return error.response; if (error.answer) return error.answer; throw error; });

  if (result.status === "1") {
    const parts = result.data.bookings.map((b) => `#${b.code} (guest ${moved(b.guest) || "untouched"}, host ${moved(b.host) || "untouched"}${cardMoved(b.gift_card)})`);
    await log.writeActivity({
      user: actor.user,
      logType: "Booking Refund Recorded",
      description: `${adminName} recorded the money for ${parts.join(", ")}. Nothing was sent.`,
      newData: { reason: body.reason, bookings: result.data.bookings },
    });
  }
  return result;
};

/** Quotes guest and host adjustments without changing the booking or either ledger. */
async function preview(id) {
  const booking = await cancellation.loadBooking(id);
  if (!booking || Number(booking.is_deleted)) return fail(404, "not_found", "That booking does not exist.");
  if (!ELIGIBLE.has(String(booking.booking_status))) return ineligible();
  const family = [booking, ...(await cancellation.childrenOf(booking, { includeCancelled: true }))];
  const eligible = family.filter(b => ELIGIBLE.has(String(b.booking_status)));
  const bookingKeys = new Map(eligible.map(b => [
    b.id, [...new Set([Number(b.id), Number(b.booking_id)])].filter(key => Number.isSafeInteger(key) && key > 0),
  ]));
  const priceDogs = queries.priceDogs([...new Set([...bookingKeys.values()].flat())]).then(rows => {
    const grouped = new Map();
    for (const row of rows) {
      const key = Number(row.booking_id);
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(row);
    }
    return grouped;
  });
  const bookings = await Promise.all(eligible.map(async b => {
    const rules = settlement.amounts(b);
    const [prior, [[guest]], [[host]], hostCredits, groupedDogs, card, charge] = await Promise.all([
      settlement.posted(b),
      sequelize.query("SELECT id, balance FROM dtm_dog_transaction WHERE userid = :id ORDER BY id DESC LIMIT 1", { replacements: { id: b.user_id } }),
      sequelize.query("SELECT id, balance FROM dtm_transaction WHERE userid = :id ORDER BY id DESC LIMIT 1", { replacements: { id: b.space_owner_id } }),
      settlement.hostRows(b),
      priceDogs,
      rules.giftCard > 0 ? settlement.giftCardState(b) : null,
      /* What the payment provider charged, so the popup's price summary shows the actual profit as the booking
         page does (owner, 23 Dec 2026). Read beside the others, so the popup waits no longer. */
      queries.providerCharge(Number(b.id)),
    ]);
    const priorHostDebit = settlement.hostDebited(hostCredits, prior);
    /* The same figures the cancellation's automatic settlement uses (owner, 8 December 2026: no
       mismatch): the wallet's part of what the guest paid less the $1 fee, and no more host money
       than the host's share and than the host was really paid for this visit. */
    const guestDue = Math.max(0, rules.wallet - prior.netCredited);
    const held = settlement.hostReceived(hostCredits);
    /* A shared friend code whose completion credit cannot be placed on this visit: no debit is
       proposed (the admin may still type one) and the screen says why. */
    const unclear = hostCredits.some(row => row.completion_unclear);
    const hostDue = unclear ? 0 : settlement.hostDue({ share: rules.hostShare, held, debited: priorHostDebit });
    const giftLeft = card ? Math.max(0, rules.giftCard - card.restored) : 0;
    const code = String(b.booking_id || b.id);
    const dogs = bookingKeys.get(b.id).flatMap(key => groupedDogs.get(key) || []).sort((a, b) => a.id - b.id);
    return { id: Number(b.id), code, price_summary: priceSummary(b, dogs, charge), fee_cents: cents(b.service_fee), total_cents: cents(b.total_price),
      guest: { account_id: Number(b.user_id), last_row_id: Number(guest?.id || 0), posted_cents: prior.netCredited, credits: prior.credits.map(row => ({ id: Number(row.id), amount_cents: cents(row.amount) })), balance: cents(guest?.balance), amount: guestDue, recorded: guestDue === 0 && prior.netCredited > 0, description: "Refund for Space Booking ID " + code },
      host: { account_id: Number(b.space_owner_id), last_row_id: Number(host?.id || 0), posted_cents: priorHostDebit, credits: hostCredits.filter(row => row.type === "c" && !row.ownership_unconfirmed).map(row => ({ id: Number(row.id), amount_cents: cents(row.amount) })), balance: cents(host?.balance), amount: hostDue, recorded: !unclear && hostDue === 0 && priorHostDebit > 0, share_cents: rules.hostShare, held_cents: held, unclear, note: unclear ? settlement.COMPLETION_UNCLEAR : null, description: "Refund for booking ID " + code },
      /* The card's part of the refund, which goes back onto the card and never into the wallet; null when no gift card paid. */
      gift_card: rules.giftCard > 0 ? { id: rules.giftCardId, share_cents: rules.giftCard, restored_cents: card ? card.restored : 0, used_cents: card ? card.used : 0,
        amount: card ? Math.min(giftLeft, card.used) : 0, missing: !card } : null };
  }));
  return ok("Booking refund", "booking_refund_preview", { bookings });
}

module.exports = { refundBooking, preview };
