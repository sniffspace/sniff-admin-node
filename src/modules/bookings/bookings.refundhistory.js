// Refund history of one booking (owner, 18 Dec 2026): every money action an admin took on it, newest first - what
// it was, when, who did it, why, and what it moved on the guest wallet, the host earnings and the gift card.
// Each of those actions writes its dtm_booking_logs row in the same transaction as its ledger rows, so this reads
// what the action itself recorded; the ledger rows stay on the page's "Wallet and host earnings" card.
const { queries, REFUND_HISTORY_MAX } = require("./bookings.queries");
const { fromUtc } = require("./bookings.helper");
const { METHODS } = require("./bookings.refunds");
const { identity } = require("../../services/identity.service");
const { firstNamesOf, nameFor } = require("../../helpers/stored-names.helper");
const { listIdentity } = require("../../helpers/list-identity.helper");
const { toDisplayText } = require("../../helpers/storedText.helper");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const LABELS = Object.freeze({
  REFUND_RECORDED: "Refund recorded",
  CANCELLED: "Cancelled with settlement",
  CANCEL: "Cancelled and refunded",
  CREDIT_REVERSED: "Credit taken back",
  HOST_CREDITED: "Host credited",
  REFUND_SENT: "Refund marked as sent",
  REFUND_CLOSED: "Refund closed without paying",
});

const centsOf = (value) => (Number.isFinite(Number(value)) ? Math.round(Number(value)) : 0);
const dollarsToCents = (value) => (Number.isFinite(Number(value)) ? Math.round(Number(value) * 100) : 0);
const text = (value) => (value === null || value === undefined ? "" : toDisplayText(String(value)).trim());

/**
 * Reads a log row's metadata, which older or damaged rows may not hold as JSON.
 *
 * @param {string|object|null} raw - The metadata column as the driver returned it.
 * @returns {object} The note, or an empty object when it cannot be read.
 */
function noteOf(raw) {
  if (raw && typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * One money movement on one account, or nothing when no money moved.
 *
 * @param {"guest"|"host"|"gift_card"} account - Whose money moved.
 * @param {"credit"|"debit"} direction - Which way it moved.
 * @param {number} amountCents - How much, in cents.
 * @returns {Array<object>} The movement, or an empty list for zero.
 */
const move = (account, direction, amountCents) => (amountCents > 0 ? [{ account, direction, amount_cents: amountCents }] : []);

/**
 * A ledger entry recorded by "Refund booking" ({ type, amount_cents }) as a movement.
 *
 * @param {"guest"|"host"} account - The ledger it was written to.
 * @param {object|null} entry - The entry kept in the action's note.
 * @returns {Array<object>} The movement, if any.
 */
const entryMove = (account, entry) => (entry ? move(account, entry.type === "d" ? "debit" : "credit", centsOf(entry.amount_cents)) : []);

/**
 * Turns one admin action into a refund history entry, or null when it moved no money.
 *
 * @param {{row_id: string, action: string, created: string, metadata: string}} row - The dtm_booking_logs row.
 * @returns {object|null} The entry; the admin's name is filled in later.
 */
function entryOf(row) {
  const note = noteOf(row.metadata);
  const base = { id: Number(row.row_id), action: row.action, label: LABELS[row.action], at: fromUtc(row.created), admin_id: Number(note.admin_id) || null, stored_name: note.admin_name || "", reason: text(note.reason), moves: [] };
  switch (row.action) {
    case "REFUND_RECORDED":
      return { ...base, moves: [...entryMove("guest", note.guest), ...entryMove("host", note.host), ...move("gift_card", "credit", centsOf(note.gift_card && note.gift_card.amount_cents))] };
    case "CANCELLED":
      if (!note.moved_money) return null;
      return { ...base, side: note.side === "host" ? "host" : "guest", moves: [
        ...move("guest", "credit", centsOf(note.wallet_credit_cents)),
        ...move("host", "debit", centsOf(note.host && note.host.amount_cents)),
        ...move("gift_card", "credit", centsOf(note.gift_card && note.gift_card.restored_cents)),
      ] };
    case "CANCEL": {
      const host = note.host_entry && note.host_entry.row_id ? entryMove("host", note.host_entry) : [];
      const moves = [...move("guest", "credit", centsOf(note.wallet_credit_cents)), ...host];
      return moves.length ? { ...base, moves } : null;
    }
    case "CREDIT_REVERSED":
      return { ...base, moves: move(note.side === "host" ? "host" : "guest", "debit", centsOf(note.amount_cents)) };
    case "HOST_CREDITED":
      return { ...base, reason: text(note.note), moves: move("host", "credit", dollarsToCents(note.amount)) };
    case "REFUND_SENT":
      /* The old cancel writes this note for the wallet credit it made at the same moment; its cancel row shows it. */
      if (note.at_cancel) return null;
      return { ...base, reason: text(note.note), sent: { amount_cents: centsOf(note.amount_cents), method_label: (METHODS[note.method] || {}).label || text(note.method), reference: text(note.reference) } };
    case "REFUND_CLOSED":
      return { ...base, closed_cents: centsOf(note.was_cents) };
    default:
      return null;
  }
}

/**
 * The refund history of one booking.
 *
 * @param {number} id - The booking row id (dtm_booking.id).
 * @param {boolean} revealed - Whether the session has entered its access code, so admins are named in full.
 * @returns {Promise<object>} The service answer: rows newest first, whether there were more, and the identity state.
 */
async function refundHistory(id, revealed) {
  const booking = await queries.clockRecord(id);
  if (!booking) return fail(404, "not_found", "That booking does not exist.");
  const rows = await queries.refundActions(id);
  const entries = rows.slice(0, REFUND_HISTORY_MAX).map(entryOf).filter(Boolean);
  const admins = [...new Set(entries.map((e) => e.admin_id).filter(Boolean))];
  /* The same reading of names as the booking's Refund card: masked copies until the code, real names after it. */
  const lookup = revealed && admins.length ? await identity.forList(admins) : null;
  const firstNames = lookup && lookup.ok ? await firstNamesOf(admins) : new Map();
  return ok("Refund history", "booking_refund_history", {
    rows: entries.map(({ admin_id: adminId, stored_name: stored, ...entry }) => ({ ...entry, by: nameFor({ id: adminId, stored, revealed, lookup, firstNames }) })),
    truncated: rows.length > REFUND_HISTORY_MAX,
    ...listIdentity(revealed, lookup),
  });
}

module.exports = { refundHistory, entryOf };
