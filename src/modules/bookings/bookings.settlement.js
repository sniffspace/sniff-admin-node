const { sequelize } = require("../../bootstrap/database");
const { ledgerKey } = require("./bookings.helper");

const { scopeHostRows, metadataOf, correctionOf } = require("./bookings.host-rows");

const cents = (value) => Math.round(Number(value || 0) * 100);

/** Returns the documented refund and host adjustments in whole cents. */
function amounts(booking) {
  const guest = Math.max(0, cents(booking.sub_total ?? booking.total_price) - cents(booking.service_fee));
  const total = Math.max(0, cents(booking.total_price));
  return { guest, hostDebit: Math.round(guest * 80 / 100), hostCredit: Math.round(total * 80 / 100) };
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
  return scopeHostRows(rows, { id: booking.id, key, code: booking.booking_id, owner: booking.space_owner_id }, transaction);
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

module.exports = { amounts, posted, hostRows, hostDebited };
