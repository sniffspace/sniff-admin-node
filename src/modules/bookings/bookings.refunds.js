// Refunds the team pays by hand (owner, 2026-10-24: "refund wallet me nhi jayga
// actual send karenge manually"). No new table: an admin cancellation leaves the
// booking's cancel row in dtm_booking_log with the amount to send in `total` and
// `transaction_id` 0. Once the money has really gone (bank / card / PayPal), an
// admin marks it sent and the guest's wallet ledger gets live's own two rows -
// exactly how live's historical manual refunds look (guest 20286, 2026-03-05):
//   c  30.00  Credit - booking cancellation for ID 50036340
//   d  30.00  Sniffspace transferred the balance to your bank account
// so the guest's balance ends where it was. "Sniffspace credit" writes the c row
// only (the money stays in the wallet). The cancel row then points at the credit
// row, the way the app's own cancellations point at theirs.
//
// "Cancelled by an admin" = a CANCEL row by actor "system" in dtm_booking_logs,
// written in the same transaction as the cancellation (the app writes guest/host).
const { sequelize } = require("../../bootstrap/database");
const { positiveInt } = require("../../config/env");
const lockHelper = require("../../helpers/lock.helper");
const log = require("../../helpers/log.helper");
const { utcNow } = require("../../helpers/clock.helper");
const { isRealDate } = require("../../helpers/db-date.helper");
const { ledgerKey } = require("./bookings.helper");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

/* What the guest's ledger says for each way the money can go back - live's own wording for each. */
const METHODS = Object.freeze({
  bank: { label: "Bank transfer", debit: "Sniffspace transferred the balance to your bank account" },
  card: { label: "Refund to the card", debit: "Refund to credit card" },
  paypal: { label: "PayPal", debit: "Sniffspace transferred the balance to your paypal account" },
  credit: { label: "Sniffspace credit (stays in the wallet)", debit: null },
});

const hint = () => `/*+ MAX_EXECUTION_TIME(${positiveInt(process.env.LIST_QUERY_TIMEOUT_MS, 8000)}) */`;
const cents = (v) => (v === null || v === undefined || v === "" ? 0 : Math.round(Number(v) * 100));
const dollars = (c) => (c / 100).toFixed(2);
const asWall = (v) => (!isRealDate(v) ? null : v instanceof Date ? v.toISOString() : `${String(v).slice(0, 19).replace(" ", "T")}.000Z`);
const insertIdOf = ([a, b]) => (typeof a === "number" ? a : a && a.insertId !== undefined ? Number(a.insertId) : b && b.insertId !== undefined ? Number(b.insertId) : 0);
const affectedOf = ([a, b]) => {
  for (const x of [b, a]) {
    if (typeof x === "number") return x;
    if (x && x.affectedRows !== undefined) return Number(x.affectedRows);
  }
  return 0;
};

const ADMIN_CANCEL = "EXISTS (SELECT 1 FROM dtm_booking_logs bl WHERE bl.booking_id = b.id AND bl.action = 'CANCEL' AND bl.actor_role = 'system')";
const stateOf = (l) => (Number(l.transaction_id) > 0 ? "sent" : cents(l.total) > 0 ? "to_send" : "none");
const STATE_LABELS = Object.freeze({ to_send: "To send", sent: "Sent", none: "No refund" });

/* The admin's own notes on a refund (sent / closed), newest per booking. */
const refundNotes = async (bookingIds) => {
  if (!bookingIds.length) return new Map();
  const [rows] = await sequelize.query(
    `SELECT ${hint()} bl.booking_id, bl.action, bl.metadata, bl.createdAt FROM dtm_booking_logs bl
      WHERE bl.booking_id IN (:ids) AND bl.actor_role = 'system' AND bl.action IN ('CANCEL', 'REFUND_SENT', 'REFUND_CLOSED') ORDER BY bl.id`,
    { replacements: { ids: bookingIds } },
  );
  const out = new Map();
  for (const r of rows) {
    let meta = r.metadata;
    if (typeof meta === "string") {
      try {
        meta = JSON.parse(meta);
      } catch {
        meta = {};
      }
    }
    const entry = out.get(Number(r.booking_id)) || {};
    entry[r.action] = { ...(meta || {}), at: r.createdAt instanceof Date ? r.createdAt.toISOString() : r.createdAt };
    out.set(Number(r.booking_id), entry);
  }
  return out;
};

const shapeRefund = (l, notes) => {
  const state = stateOf(l);
  const cancel = notes.CANCEL || {};
  const sent = notes.REFUND_SENT || null;
  const closed = notes.REFUND_CLOSED || null;
  return {
    state,
    /* A refund credited when the booking was cancelled (owner, 26 Nov 2026) reads as such. */
    state_label: state === "sent" && sent && sent.method === "credit" ? "Credited to SniffBank" : STATE_LABELS[state],
    amount_cents: cents(l.total),
    cancelled_at: asWall(l.log_date), // Sydney wall clock
    cancelled_by: cancel.admin_name ? { id: cancel.admin_id || null, name: cancel.admin_name } : null,
    side: cancel.side || null,
    refund_rule_cents: cancel.refund_rule_cents ?? null,
    gift_card_restored_cents: cancel.gift_card_restored_cents || 0,
    sent: state === "sent" && sent ? { method: sent.method, method_label: (METHODS[sent.method] || {}).label || sent.method, reference: sent.reference || "", note: sent.note || "", amount_cents: sent.amount_cents, by: sent.admin_name || "", by_id: Number(sent.admin_id) || null, at: sent.at, at_cancel: Boolean(sent.at_cancel) } : null,
    /* by_id: the admin, so the page can name them in full after the access code (the name kept here is a masked copy). */
    closed: state === "none" && closed ? { reason: closed.reason || "", was_cents: closed.was_cents || 0, by: closed.admin_name || "", by_id: Number(closed.admin_id) || null, at: closed.at } : null,
  };
};

/** The refund on one booking, for its page; null when an admin did not cancel it. */
const refundOf = async (bookingId) => {
  const [[row]] = await sequelize.query(
    `SELECT ${hint()} l.id, l.total, l.transaction_id, l.log_date FROM dtm_booking_log l JOIN dtm_booking b ON b.id = l.book_id
      WHERE l.book_id = :id AND l.booking_status = '3' AND ${ADMIN_CANCEL} ORDER BY l.id DESC LIMIT 1`,
    { replacements: { id: bookingId } },
  );
  if (!row) return null;
  const notes = await refundNotes([Number(bookingId)]);
  return shapeRefund(row, notes.get(Number(bookingId)) || {});
};

/* ---------------- sent / closed ---------------- */

const BUSY = "Someone else is changing this guest's wallet right now. Please try again in a moment.";

/* The refund being acted on, locked: the booking's newest cancel row, only when an admin cancelled it. */
const lockRefund = async (bookingId, transaction) => {
  const [[row]] = await sequelize.query(
    `SELECT l.id, l.total, l.transaction_id, b.id AS booking_id, b.booking_id AS code, b.user_id, b.booking_date, b.booking_time_zone, b.booking_status, b.is_deleted
       FROM dtm_booking_log l JOIN dtm_booking b ON b.id = l.book_id
      WHERE l.book_id = :id AND l.booking_status = '3' AND ${ADMIN_CANCEL} ORDER BY l.id DESC LIMIT 1 FOR UPDATE`,
    { replacements: { id: bookingId }, transaction },
  );
  return row || null;
};

class Refused extends Error {
  constructor(answer) {
    super(answer.message);
    this.answer = answer;
  }
}

const activity = async ({ bookingId, people, action, summary, metadata, transaction }) => {
  for (const userId of [...new Set(people.map(Number).filter(Boolean))]) {
    await sequelize.query(
      `INSERT INTO dtm_booking_logs (booking_id, user_id, actor_role, action, summary, changes, metadata, createdAt)
       VALUES (:bookingId, :userId, 'system', :action, :summary, NULL, :metadata, :createdAt)`,
      { replacements: { bookingId, userId, action, summary: String(summary).slice(0, 500), metadata: JSON.stringify(metadata), createdAt: utcNow() }, transaction },
    );
  }
};

/* One row of the guest's SniffBank ledger (dtm_dog_transaction), shaped like live's own rows. */
const guestLedgerRow = async ({ booking, type, description, amountCents, balanceCents, transaction }) =>
  insertIdOf(
    await sequelize.query(
      `INSERT INTO dtm_dog_transaction (userid, booking_id, type, description, amount, balance, booking_date, created_date, user_time_zone)
       VALUES (:userId, :bookingId, :type, :description, :amount, :balance, :bookingDate, :createdDate, :zone)`,
      {
        replacements: {
          userId: Number(booking.user_id),
          bookingId: ledgerKey(booking),
          type,
          description,
          amount: dollars(amountCents),
          balance: dollars(balanceCents),
          bookingDate: isRealDate(booking.booking_date) ? booking.booking_date : utcNow(),
          createdDate: utcNow(),
          zone: String(booking.booking_time_zone || "").trim() || null,
        },
        transaction,
      },
    ),
  );

/**
 * The guest's SniffBank credit for a cancelled booking - live's own manual refund row (the
 * owner's process, 26 Nov 2026): "Credit - booking cancellation for ID <booking number>", the
 * guest's newest balance plus the amount. The caller holds the wallet:<guest> lock and passes
 * its transaction. Used by an admin cancellation and by "Mark as sent".
 * @param {{booking: {id: number, booking_id: string, user_id: number, booking_date: any, booking_time_zone: string}, amountCents: number, transaction: object}} args
 * @returns {Promise<{rowId: number, balanceCents: number}>}
 */
const creditGuestWallet = async ({ booking, amountCents, transaction }) => {
  const userId = Number(booking.user_id);
  const [[last]] = await sequelize.query("SELECT t.balance FROM dtm_dog_transaction t WHERE t.userid = :userId ORDER BY t.id DESC LIMIT 1 FOR UPDATE", { replacements: { userId }, transaction });
  /* The app's ledger rule (dogTransaction.service): each row's stored balance is the previous one +/- the amount, never below 0. */
  const balanceCents = Math.max(cents(last && last.balance) + amountCents, 0);
  const number = String(booking.booking_id || "").trim() || String(ledgerKey(booking));
  const rowId = await guestLedgerRow({ booking, type: "c", description: `Credit - booking cancellation for ID ${number}`, amountCents, balanceCents, transaction });
  return { rowId, balanceCents };
};

/**
 * Records that the money has really been paid back, and writes the guest's ledger rows.
 * @param {{method: string, amount_cents: number, reference?: string, note?: string}} body
 */
const markSent = async (bookingId, body, actor) => {
  const [[found]] = await sequelize.query("SELECT b.user_id, b.space_owner_id FROM dtm_booking b WHERE b.id = :id", { replacements: { id: bookingId } });
  if (!found) return fail(404, "not_found", "That booking does not exist.");
  const method = METHODS[body.method];
  const adminName = log.displayName(actor.user) || `Admin ${actor.id}`;

  const result = await lockHelper.withNamedLocks([`wallet:${Number(found.user_id)}`], BUSY, async () => {
    try {
      return await sequelize.transaction(async (transaction) => {
        const r = await lockRefund(bookingId, transaction);
        if (!r || Number(r.is_deleted) || String(r.booking_status) !== "3") throw new Refused(fail(404, "not_found", "There is no refund from an admin cancellation on this booking."));
        if (Number(r.transaction_id) > 0) throw new Refused(fail(409, "already_sent", "This refund is already marked as sent."));
        const owed = cents(r.total);
        if (owed <= 0) throw new Refused(fail(409, "nothing_to_send", "There is nothing to send on this booking."));
        if (body.amount_cents > owed) throw new Refused(fail(400, "amount_too_large", `The amount sent cannot be more than the refund recorded: $${dollars(owed)}.`));

        const userId = Number(r.user_id);
        const booking = { id: r.booking_id, booking_id: r.code, user_id: userId, booking_date: r.booking_date, booking_time_zone: r.booking_time_zone };
        const { rowId: creditId, balanceCents: afterCredit } = await creditGuestWallet({ booking, amountCents: body.amount_cents, transaction });
        const afterDebit = Math.max(afterCredit - body.amount_cents, 0);
        const debitId = method.debit ? await guestLedgerRow({ booking, type: "d", description: method.debit, amountCents: body.amount_cents, balanceCents: afterDebit, transaction }) : null;
        const linked = await sequelize.query("UPDATE dtm_booking_log SET transaction_id = :creditId, total = :amount WHERE id = :logId AND transaction_id = 0", {
          replacements: { creditId, amount: dollars(body.amount_cents), logId: r.id },
          transaction,
        });
        if (affectedOf(linked) !== 1) throw new Refused(fail(409, "already_sent", "This refund is already marked as sent."));
        const metadata = { by: "admin", admin_id: actor.id, admin_name: adminName, method: body.method, reference: body.reference || "", note: body.note || "", amount_cents: body.amount_cents, recorded_cents: owed, credit_row: creditId, debit_row: debitId };
        await activity({ bookingId: Number(r.booking_id), people: [userId, found.space_owner_id], action: "REFUND_SENT", summary: `Refund of $${dollars(body.amount_cents)} sent by ${method.label.toLowerCase()}${body.reference ? ` (${body.reference})` : ""}`, metadata, transaction });
        return ok("The refund is marked as sent.", "refund_sent", { code: r.code, amount_cents: body.amount_cents, method: body.method, credit_row: creditId, debit_row: debitId, balance_cents: method.debit ? afterDebit : afterCredit });
      });
    } catch (error) {
      if (error instanceof Refused) return error.answer;
      throw error;
    }
  });
  if (result.status === "1") {
    await log.writeActivity({
      user: actor.user,
      logType: "Booking Refund Sent",
      description: `Refund of $${dollars(result.data.amount_cents)} for booking #${result.data.code} marked as sent by ${adminName} (${method.label}${body.reference ? `, reference ${body.reference}` : ""}).`,
      newData: { method: body.method, reference: body.reference || "", amount: dollars(result.data.amount_cents), credit_row: result.data.credit_row, debit_row: result.data.debit_row },
    });
  }
  return result;
};

/** No refund after all (the guest agreed, or it was settled elsewhere): the amount to send becomes 0, with the reason kept. */
const closeRefund = async (bookingId, body, actor) => {
  const adminName = log.displayName(actor.user) || `Admin ${actor.id}`;
  let answer;
  try {
    answer = await sequelize.transaction(async (transaction) => {
      const r = await lockRefund(bookingId, transaction);
      if (!r || Number(r.is_deleted)) throw new Refused(fail(404, "not_found", "There is no refund from an admin cancellation on this booking."));
      if (Number(r.transaction_id) > 0) throw new Refused(fail(409, "already_sent", "This refund is already marked as sent, so it cannot be closed."));
      const was = cents(r.total);
      if (was <= 0) throw new Refused(fail(409, "nothing_to_send", "There is nothing to send on this booking."));
      const closed = await sequelize.query("UPDATE dtm_booking_log SET total = 0 WHERE id = :logId AND transaction_id = 0 AND total > 0", { replacements: { logId: r.id }, transaction });
      if (affectedOf(closed) !== 1) throw new Refused(fail(409, "changed", "This refund has just changed. Please look again."));
      const [[who]] = await sequelize.query("SELECT b.space_owner_id FROM dtm_booking b WHERE b.id = :id", { replacements: { id: bookingId }, transaction });
      await activity({ bookingId: Number(bookingId), people: [r.user_id, who && who.space_owner_id], action: "REFUND_CLOSED", summary: `No refund after all ($${dollars(was)} was to be sent): ${body.reason}`, metadata: { by: "admin", admin_id: actor.id, admin_name: adminName, reason: body.reason, was_cents: was }, transaction });
      return ok("The refund is closed: nothing will be sent.", "refund_closed", { code: r.code, was_cents: was });
    });
  } catch (error) {
    if (error instanceof Refused) return error.answer;
    throw error;
  }
  await log.writeActivity({ user: actor.user, logType: "Booking Refund Closed", description: `Refund of $${dollars(answer.data.was_cents)} for booking #${answer.data.code} closed by ${adminName} - nothing will be sent. Reason: ${body.reason}` });
  return answer;
};

/* guestLedgerRow and ledgerKey are shared with the Refund booking action
   (bookings.refundbooking), so one function writes every dtm_dog_transaction row. */
module.exports = { refundOf, markSent, closeRefund, creditGuestWallet, guestLedgerRow, ledgerKey, METHODS, STATE_LABELS };
