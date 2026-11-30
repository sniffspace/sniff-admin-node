const { sequelize } = require("../../bootstrap/database");
const { withNamedLocks } = require("../../helpers/lock.helper");
const cancellation = require("./bookings.cancel");
const { guestLedgerRow, ledgerKey } = require("./bookings.refunds");

const fail = (code, type, message) => ({ status: "0", code, type, message });
const ok = (data, message) => ({ status: "1", code: 200, type: "booking_credit_adjustment", data, message });
const cents = amount => Math.round(Number(amount || 0) * 100);
const { scopeHostRows } = require("./bookings.host-rows");
const ledger = { guest: "dtm_dog_transaction", host: "dtm_transaction" };

/** Reads the booking-owned credit, linked deductions and current ledger balance. */
async function quote(b, side, rowId, transaction) {
  const table = ledger[side];
  const owner = Number(side === "guest" ? b.user_id : b.space_owner_id);
  const keys = side === "guest" ? [ledgerKey(b)] : [...new Set([String(ledgerKey(b)), String(b.booking_id || ledgerKey(b))])];
  const options = { replacements: { rowId, owner, keys, id: b.id }, transaction };
  const [[[credit]], [[latest]], [events]] = await Promise.all([
    sequelize.query(`SELECT id, amount, description, booking_id FROM ${table} WHERE id = :rowId AND userid = :owner AND booking_id IN (:keys) AND type = 'c'`, options),
    sequelize.query(`SELECT id, balance FROM ${table} WHERE userid = :owner ORDER BY id DESC LIMIT 1` + (transaction ? " FOR UPDATE" : ""), options),
    sequelize.query("SELECT metadata FROM dtm_booking_logs WHERE booking_id = :id AND user_id = :owner AND actor_role = 'system' AND action IN ('CREDIT_REVERSED','REFUND_SENT')", options),
  ]);
  if (!credit) return fail(404, "not_found", "That credit does not belong to this booking and account.");
  if (side === "host" && String(b.booking_id) !== String(ledgerKey(b))) {
    const [owned] = await scopeHostRows([credit], { id: b.id, code: b.booking_id, key: ledgerKey(b), owner }, transaction);
    if (!owned || owned.ownership_unconfirmed) return fail(409, "ambiguous_credit", "This credit cannot be matched to this visit.");
  }
  let debited = 0;
  for (const event of events) {
    let note = event.metadata;
    if (typeof note === "string") { try { note = JSON.parse(note); } catch { continue; } }
    if (note?.debit_row && Number(note.credit_row) === rowId && (note.side || "guest") === side) debited += Number(note.amount_cents || 0);
  }
  if (side === "host") {
    const [[reversal]] = await sequelize.query("SELECT id AS reversal_id FROM dtm_transaction WHERE userid = :owner AND booking_id IN (:keys) AND type = 'd' AND description LIKE :marker LIMIT 1", { ...options, replacements: { ...options.replacements, marker: "Reversal of transaction #" + rowId + ".%" } });
    if (reversal?.reversal_id) debited = cents(credit.amount);
  }
  const credited = cents(credit.amount);
  const balance = cents(latest?.balance);
  const remaining = Math.max(0, credited - debited);
  return ok({ side, credit_row: rowId, description: credit.description || "", credit_cents: credited, debited_cents: debited,
    remaining_cents: remaining, balance_cents: balance, max_cents: side === "guest" ? Math.min(remaining, Math.max(0, balance)) : remaining }, "Debit this credit");
}

/** Quotes or records a debit against one immutable credit row under the booking and wallet locks. */
async function adjust(id, side, rowId, body, actor) {
  const b = await cancellation.loadBooking(id);
  if (!b || Number(b.is_deleted)) return fail(404, "not_found", "That booking does not exist.");
  if (!body) return quote(b, side, rowId);
  const owner = Number(side === "guest" ? b.user_id : b.space_owner_id);
  const key = side === "guest" ? "wallet:" + owner : "wallet:host:" + owner;
  return withNamedLocks(["booking-family:" + (Number(b.ref_id) || id), key], "The account is being updated. Try again.", () =>
    sequelize.transaction(async transaction => {
      const locked = await cancellation.loadBooking(id, { transaction, lock: true });
      if (!locked || Number(locked.is_deleted) || Number(side === "guest" ? locked.user_id : locked.space_owner_id) !== owner) return fail(409, "changed", "The booking has changed. Reopen the credit.");
      const result = await quote(locked, side, rowId, transaction);
      if (result.status !== "1") return result;
      const q = result.data;
      if (q.remaining_cents !== body.expected_remaining_cents || q.balance_cents !== body.expected_balance_cents) return fail(409, "changed", "The credit or balance has changed. Review the updated figures.");
      if (body.amount_cents > q.max_cents) return fail(400, "amount_too_large", "The debit exceeds the amount available on this credit.");
      const description = "Debit of credit #" + rowId + ". " + body.reason;
      const balance = q.balance_cents - body.amount_cents;
      const debitId = side === "guest" ? await guestLedgerRow({ booking: locked, type: "d", description, amountCents: body.amount_cents, balanceCents: balance, transaction })
        : await cancellation.writeHostEntry({ booking: locked, entry: { type: "d", amount_cents: body.amount_cents, description }, transaction });
      if (!debitId) throw new Error("The debit row could not be identified");
      await cancellation.writeBookingActivity({ booking: locked, action: "CREDIT_REVERSED", summary: "Debit recorded against " + side + " credit #" + rowId,
        changes: null, metadata: { by: "admin", admin_id: actor.id, side, credit_row: rowId, debit_row: debitId, amount_cents: body.amount_cents, before_cents: q.balance_cents, balance_cents: balance, reason: body.reason }, transaction });
      return ok({ debit_row: debitId, amount_cents: body.amount_cents, balance_cents: balance }, "Debit recorded");
    }));
}
module.exports = { adjust };
