const { createHash } = require("node:crypto");
const { sequelize } = require("../../bootstrap/database");
const settlement = require("./bookings.settlement");
const { creditGuestWallet } = require("./bookings.refunds");
const cancellation = require("./bookings.cancel");
const { STATUS_LABELS, statusOf } = require("./bookings.helper");
const lockHelper = require("../../helpers/lock.helper");
const log = require("../../helpers/log.helper");
const mail = require("./bookings.mail");
const guard = require("../../services/send-guard.service");
const { utcNow } = require("../../helpers/clock.helper");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const SIDES = Object.freeze(["guest", "host"]);
const BUSY = "Someone else is changing this booking right now. Please try again in a moment.";
/* Who a cancellation writes to (owner, 7 December 2026: "email bhi jana chaiyye old myadmin ki
   tarah"): the guest and the host, as the old admin did. No admin copy, no push, no SMS. */
const EMAILS_TO = Object.freeze(["guest", "host"]);
const CANCELLED = "3";
const COMPLETED = "4";

/** The booking and the friends' bookings that cancel with it, as one list. */
const familyOf = async (booking, { transaction } = {}) => [booking, ...(await cancellation.childrenOf(booking, { transaction }))];

const shape = (b) => ({
  id: Number(b.id),
  code: String(b.booking_id || "").trim(),
  status: String(b.booking_status),
  status_label: STATUS_LABELS[statusOf(b.booking_status)] || String(b.booking_status),
  completed: String(b.booking_status) === COMPLETED,
  space_name: b.space_name || "",
  guest_name: String(b.guest_firstname || b.user_name || "").trim(),
  date: b.booking_date instanceof Date && !Number.isNaN(b.booking_date.getTime()) ? b.booking_date.toISOString().slice(0, 10) : /^\d{4}-\d{2}-\d{2}/.exec(String(b.booking_date || ""))?.[0] || null,
  from: b.checkin_time || "",
  to: b.checkout_time || "",
  /* Live's rule, said plainly so the popup can show it: a completed visit's own row becomes
     the cancellation instead of a new row being added. */
  log_row_action: String(b.booking_status) === COMPLETED ? "replaces_completed_row" : "inserts_cancel_row",
});

const money = (c) => `$${(c / 100).toFixed(2)}`;

/**
 * Calculates outstanding movements and identifies accounts needing review.
 *
 * @param {object} booking - The individual booking row.
 * @param {boolean} includeHost - Whether to include the host's ledger.
 * @param {object} [transaction] - The existing transaction during confirmation (the gift card is then locked).
 * @returns {Promise<object>} The outstanding amounts in cents (guest = wallet, gift = onto the card,
 *   host = taken back from the host) and any reconciliation issues.
 */
async function quoteFor(booking, includeHost, transaction) {
  const amounts = settlement.amounts(booking);
  const [prior, rows, card] = await Promise.all([
    settlement.posted(booking, transaction),
    includeHost ? settlement.hostRows(booking, transaction) : [],
    amounts.giftCard > 0 ? settlement.giftCardState(booking, transaction) : null,
  ]);
  const hostPosted = includeHost ? settlement.hostDebited(rows, prior) : 0;
  const held = includeHost ? settlement.hostReceived(rows) : 0;
  const price = booking.sub_total ?? booking.total_price;
  const hasPrice = price != null && String(price).trim() !== "" && Number.isFinite(Number(price)) && Number(price) >= 0 &&
    booking.service_fee != null && Number.isFinite(Number(booking.service_fee)) && ["1", "4"].includes(String(booking.booking_status));
  const priceIssue = hasPrice ? null : "A confirmed booking amount is unavailable.";
  const guestIssue = priceIssue || (Number(booking.user_id) > 0 ? null : "The guest wallet could not be identified.")
    || (amounts.giftCard > 0 && !card ? "The gift card this booking used no longer exists, so its share cannot be put back. Settle this booking by hand." : null);
  let hostIssue = priceIssue;
  if (!hostIssue && !(Number(booking.space_owner_id) > 0)) hostIssue = "The host earnings account could not be identified.";
  if (!hostIssue && rows.some(row => row.ownership_unconfirmed && (row.type === "d" || /reversal/i.test(row.description || "")))) {
    hostIssue = "A previous host entry uses a shared booking number. Its visit must be verified.";
  }
  if (!hostIssue && rows.some(row => row.completion_unclear)) hostIssue = settlement.COMPLETION_UNCLEAR;
  /* The card takes back no more than its share less what is already back on it, and no more
     than the card shows as used; what the card cannot take is never moved into the wallet. */
  const giftLeft = card ? Math.max(0, amounts.giftCard - card.restored) : 0;
  const gift = card ? Math.min(giftLeft, card.used) : 0;
  const guest = Math.max(0, amounts.wallet - prior.netCredited);
  const host = includeHost ? settlement.hostDue({ share: amounts.hostShare, held, debited: hostPosted }) : 0;
  const guestZero = prior.netCredited > 0 ? "The guest has already received the refundable amount."
    : amounts.guest === 0 && String(booking.payment_method) === "3" ? "Nothing was paid for this booking, so no credit is due."
      : amounts.guest > 0 && amounts.wallet === 0 ? "The whole refund goes back onto the gift card."
        : "No guest credit is due after the booking fee.";
  const giftNote = !card || amounts.giftCard === 0 ? null
    : giftLeft === 0 ? "The gift card share is already back on the card."
      : gift < giftLeft ? `The gift card shows only ${money(card.used)} used, so only ${money(gift)} can go back onto it.`
        : null;
  const hostZero = hostPosted > 0 && hostPosted >= Math.min(amounts.hostShare, held) ? "The host debit has already been recorded."
    : held === 0 ? "The host has not been paid for this booking yet, so there is nothing to take back."
      : amounts.hostShare === 0 ? "The host earned nothing from this booking, so there is nothing to take back."
        : "No host earnings debit is due.";
  return {
    booking, prior, amounts, guest, gift, host, guestIssue, hostIssue,
    guestNote: guestIssue || (guest === 0 ? guestZero : null),
    giftNote: guestIssue ? null : giftNote,
    hostNote: hostIssue || (host === 0 ? hostZero : null),
  };
}

/**
 * Binds confirmation to the affected accounts, statuses and displayed amounts.
 *
 * @param {object[]} quotes - The individual booking quotes in this cancellation.
 * @param {string} mode - The selected automatic settlement.
 * @returns {string} The fingerprint of the reviewed instructions.
 */
function quoteToken(quotes, mode) {
  const both = mode === "host_debit_guest_credit";
  const entries = quotes.map(({ booking, guest, gift, host }) => [
    Number(booking.id), String(booking.booking_status), Number(booking.user_id), guest, Number(booking.discount_id || 0), gift,
    ...(both ? [Number(booking.space_owner_id), host] : []),
  ]).sort((a, b) => a[0] - b[0]);
  return createHash("sha256").update(JSON.stringify([mode, entries])).digest("hex");
}

/**
 * What cancelling this booking would change, with nothing written.
 * @param {number} id
 */
const preview = async (id) => {
  const b = await cancellation.loadBooking(id);
  if (!b || Number(b.is_deleted)) return fail(404, "not_found", "That booking does not exist.");
  if (String(b.booking_status) === CANCELLED) return fail(409, "already_cancelled", "This booking is already cancelled.");
  const family = await familyOf(b);
  const quotes = await Promise.all(family.map(booking => quoteFor(booking, true)));
  const rows = quotes.map((q, i) => ({
    ...shape(q.booking),
    wallet_credit_cents: q.guestIssue ? null : q.guest,
    gift_card_cents: q.guestIssue ? null : q.gift,
    host_debit_cents: q.hostIssue ? null : q.host,
    guest_credit_note: q.guestNote,
    gift_card_note: q.giftNote,
    host_debit_note: q.hostNote,
    role: i === 0 ? "main" : "friend",
  }));
  return ok("What cancelling would change", "booking_cancel_preview", {
    bookings: rows,
    settlement_quotes: {
      guest_credit: quotes.every(q => !q.guestIssue) ? quoteToken(quotes, "guest_credit") : null,
      host_debit_guest_credit: quotes.every(q => !q.guestIssue && !q.hostIssue) ? quoteToken(quotes, "host_debit_guest_credit") : null,
    },
    moves_money: rows.some(row => row.wallet_credit_cents > 0 || row.gift_card_cents > 0 || row.host_debit_cents > 0),
    sends_nothing: false,
    emails_to: EMAILS_TO,
    /* Said before the admin confirms, so the popup never promises an email the kill-switch will stop. */
    emails_blocked: guard.isBlocked(),
  });
};

/**
 * Cancels the booking family and posts the selected ledger adjustments in one transaction.
 * @param {number} id
 * @param {{side: string, reason: string, automatic_credit?: boolean, settlement_mode?: string, settlement_quote?: string}} body - Cancellation instructions.
 * @param {object} actor - Authenticated admin.
 * @returns {Promise<object>} Cancellation outcome and posted ledger references.
 */
const cancelBooking = async (id, body, actor) => {
  const mode = body.settlement_mode ?? (body.automatic_credit === true ? "guest_credit" : "none");
  if (!["none", "guest_credit", "host_debit_guest_credit"].includes(mode)) return fail(400, "validation", "Choose a settlement option.");
  const automaticCredit = mode !== "none";
  const debitHost = mode === "host_debit_guest_credit";
  const adminName = log.displayName(actor.user) || `Admin ${actor.id}`;
  if (!SIDES.includes(String(body.side))) return fail(400, "validation", "Choose whether the booking is cancelled for the guest or for the host.");
  /* The bookings this run really cancelled, kept for the emails that go out once it is committed. */
  let cancelled = [];

  const first = await cancellation.loadBooking(id);
  if (!first || Number(first.is_deleted)) return fail(404, "not_found", "That booking does not exist.");
  const rootId = Number(first.ref_id) > 0 && Number(first.ref_id) !== Number(first.id) ? Number(first.ref_id) : Number(first.id);

  const result = await lockHelper.withNamedLocks([`booking-family:${rootId}`], BUSY, async (on) => {
    const members = automaticCredit ? await familyOf(first) : [];
    /* The app's lock names (wallet:<guest>, wallet:host:<host>, giftcard:<id>), sorted: an admin
       settlement and anything the app does to the same wallet or card wait for each other. */
    const accountKeys = booking => {
      const giftCardId = settlement.amounts(booking).giftCardId;
      return [
        "wallet:" + Number(booking.user_id),
        ...(debitHost ? ["wallet:host:" + Number(booking.space_owner_id)] : []),
        ...(giftCardId ? ["giftcard:" + giftCardId] : []),
      ];
    };
    const walletKeys = [...new Set(members.flatMap(accountKeys))].sort();
    return lockHelper.withNamedLocks(walletKeys, BUSY, async () => {
      try {
        return await sequelize.transaction(async (transaction) => {
          const b = await cancellation.loadBooking(id, { transaction, lock: true });
          if (!b || Number(b.is_deleted)) return fail(404, "not_found", "That booking does not exist.");
          if (String(b.booking_status) === CANCELLED) return fail(409, "already_cancelled", "This booking is already cancelled.");

          const family = await familyOf(b, { transaction });
          if (automaticCredit && family.flatMap(accountKeys).some(key => !walletKeys.includes(key))) return fail(409, "changed", "The booking changed. Open it again.");
          const quotes = automaticCredit ? await Promise.all(family.map(row => quoteFor(row, debitHost, transaction))) : [];
          if (automaticCredit && quotes.some(q => q.guestIssue || (debitHost && q.hostIssue))) {
            return fail(409, "settlement_unavailable", "The settlement could not be verified. Review the booking and ledger entries.");
          }
          if (body.settlement_mode && automaticCredit && quoteToken(quotes, mode) !== body.settlement_quote) {
            return fail(409, "settlement_changed", "The settlement has changed. Review the updated amounts before cancelling.");
          }
          const done = [];
          const mailTargets = [];
          for (const [index, x] of family.entries()) {
            const was = String(x.booking_status);
            /* Conditional on the status we read, so a cancellation that happened meanwhile cannot be overwritten. */
            const updated = await sequelize.query(
              `UPDATE dtm_booking SET booking_status = '3', cancel_reason = :reason, cancel_userid = :adminId, cancel_by = :side
                WHERE id = :id AND booking_status = :expected`,
              { replacements: { reason: body.reason, adminId: actor.id, side: body.side, id: x.id, expected: was }, transaction },
            );
            if (cancellation.affectedOf(updated) !== 1) {
              throw Object.assign(new Error("Booking changed"), { response: fail(409, "changed", "This booking changed while you were looking at it. Please open it again.") });
            }

            const quote = quotes[index];
            const prior = quote?.prior;
            const credit = quote?.guest ?? 0;
            const giftCents = quote?.gift ?? 0;
            const debit = quote?.host ?? 0;
            /* The card's share first, as the app does (BUG-932), then the wallet. */
            const restored = giftCents > 0 ? await cancellation.restoreGiftCard({ booking: x, amountCents: giftCents, transaction }) : 0;
            if (restored !== giftCents) throw new Error("The gift card share could not be put back.");
            const wallet = credit > 0 ? await creditGuestWallet({ booking: x, amountCents: credit, transaction }) : null;
            const host = debit > 0 ? await cancellation.writeHostEntry({
              booking: x, transaction, receipt: true,
              entry: { type: "d", amount_cents: debit, description: "Refund for booking ID " + String(x.booking_id || x.id) },
            }) : null;
            if ((credit && !wallet?.rowId) || (debit && !host?.row_id)) throw new Error("The settlement entry could not be recorded.");
            const logRow = await cancellation.writeCancelLogRow({ booking: x, totalCents: Math.round(Number(x.sub_total || 0) * 100), transactionId: wallet?.rowId || prior?.credits[0]?.id || 0, completed: was === COMPLETED, transaction });

            await cancellation.writeBookingActivity({
              booking: x,
              action: "CANCELLED",
              summary: `Cancelled for the ${body.side} by ${adminName}. ${automaticCredit ? "Guest wallet credit: " + (credit / 100).toFixed(2) + "." + (restored ? " Back onto the gift card: " + (restored / 100).toFixed(2) + "." : "") + (debitHost ? " Host earnings debit: " + (debit / 100).toFixed(2) + "." : "") : "Manual settlement selected."}`,
              changes: { booking_status: { from: was, to: CANCELLED } },
              metadata: { by: "admin", admin_id: actor.id, admin_name: adminName, side: body.side, reason: body.reason, settlement_mode: mode, automatic_credit: automaticCredit, moved_money: credit > 0 || restored > 0 || debit > 0, host: host && { ...host, type: "d", amount_cents: debit }, wallet_credit_cents: credit, wallet_row: wallet?.rowId || null, gift_card: restored ? { id: Number(x.discount_id), restored_cents: restored } : null, log_row: logRow.id },
              transaction,
            });

            mailTargets.push({ booking: x, credit_cents: wallet?.rowId ? credit : 0, gift_card_cents: restored, full_credit_cents: quote ? quote.amounts.guest : 0 });
            done.push({ host_debit_cents: debit, host_row: host?.row_id || null, wallet_credit_cents: credit, wallet_row: wallet?.rowId || null, gift_card_cents: restored, id: Number(x.id), code: String(x.booking_id || "").trim(), was, log_row: logRow.id, replaced_completed_row: logRow.replaced_completed_row });
          }
          cancelled = mailTargets;
          const movedMoney = done.some(x => x.wallet_row || x.host_row || x.gift_card_cents > 0);
          const status = done.length === 1 ? "The booking is cancelled." : `${done.length} bookings are cancelled.`;
          const outcome = movedMoney
            ? [done.some(row => row.wallet_row) && "Guest wallet credit recorded.", done.some(row => row.gift_card_cents > 0) && "Gift card share put back onto the card.", done.some(row => row.host_row) && "Host earnings debit recorded."].filter(Boolean).join(" ")
            : automaticCredit ? "No further ledger adjustment was due." : "Refunds, credits and debits can be recorded manually.";
          return ok(status + " " + outcome, "booking_cancelled", {
            side: body.side, bookings: done, moved_money: movedMoney, automatic_credit: automaticCredit, settlement_mode: mode, settlement_note: outcome,
          });
        });
      } catch (error) {
        if (error.response) return error.response;
        /* restoreGiftCard refuses with the cancel module's own answer (a card that has gone). */
        if (error.answer) return error.answer;
        throw error;
      }
    }, { on });
  });

  if (result.status === "1") {
    /* Only after the cancellation is committed, and never able to undo or fail it: a guest must
       not read "cancelled" for a booking that is still standing, and a mail service that is down
       must not leave the admin believing the booking was not cancelled. */
    let emails = [];
    try {
      emails = await mail.sendCancellationEmails({ targets: cancelled, side: body.side, message: "", admin: { name: adminName }, recipients: EMAILS_TO });
    } catch (error) {
      console.error("[booking-cancel] the cancellation emails could not be prepared:", error && error.message);
      emails = cancelled.flatMap((t) => EMAILS_TO.map((recipient) => ({ booking_id: t.booking.booking_id, recipient, sent: false, reason: "the email could not be prepared" })));
    }
    const sentCount = emails.filter((e) => e.sent).length;
    const emailNote = !emails.length ? ""
      : sentCount === emails.length ? " The guest and the host have been emailed."
      : emails.every((e) => e.blocked) ? " The emails to the guest and the host were not sent: sending is switched off."
      : ` ${sentCount} of ${emails.length} emails were sent; the others were not sent.`;
    result.data.emails = emails.map(({ booking_id, recipient, sent, blocked, skipped, reason }) => ({ booking_id, recipient, sent, ...(blocked ? { blocked } : {}), ...(skipped ? { skipped } : {}), ...(reason ? { reason } : {}) }));
    result.message += emailNote;
    result.data.email_note = emailNote.trim();
    const codes = result.data.bookings.map((x) => `#${x.code}`).join(", ");
    await log.writeActivity({
      user: actor.user,
      logType: "Booking Cancelled",
      description: `${adminName} cancelled ${codes} for the ${body.side}.`,
      newData: { side: body.side, reason: body.reason, bookings: result.data.bookings.map((x) => x.code), emails: result.data.emails, settlement_mode: mode, automatic_credit: automaticCredit, moved_money: result.data.moved_money, at: utcNow() },
    });
  }
  return result;
};

module.exports = { preview, cancelBooking, SIDES };
