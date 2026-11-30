const { sequelize } = require("../../bootstrap/database");

function metadataOf(value) {
  if (typeof value !== "string") return value || {};
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

const correctionOf = description => /^(?:Reversal|Correction) of transaction #(\d+)\./i.exec(description || "")?.[1];

/**
 * Maps host ledger row IDs to visits recorded by their audit events and corrections.
 *
 * @param {object[]} links - Booking log records scoped to the candidate visits.
 * @param {object[]} rows - Candidate ledger rows, including any corrections.
 * @returns {Map<number, number>} Ledger row IDs with recorded booking ownership.
 */
function hostRowVisits(links, rows) {
  const visits = new Map();
  for (const row of links) {
    const note = metadataOf(row.metadata);
    const ids = [note.host?.row_id, note.host_entry?.row_id];
    if (row.action === "HOST_CREDITED") ids.push(note.row_id);
    if (note.side === "host" && row.action === "CREDIT_REVERSED") ids.push(note.credit_row, note.debit_row);
    for (const entry of ids.filter(Boolean)) visits.set(Number(entry), Number(row.booking_row));
  }
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    const original = Number(correctionOf(row.description));
    if (original && visits.has(original)) visits.set(Number(row.id), visits.get(original));
  }
  return visits;
}

/**
 * Attributes legacy host entries with a shared friend code to the visit in their audit trail.
 *
 * @param {object[]} rows - Candidate host transactions, with their original booking keys.
 * @param {object} booking - Visit id, host id, public code and unique ledger key.
 * @param {object} [transaction] - The existing transaction when posting a settlement.
 * @returns {Promise<object[]>} Rows for the visit, with unresolved legacy ownership flagged separately.
 */
async function scopeHostRows(rows, { id, code, key, owner }, transaction) {
  if (!id || !code || String(code) === String(key) || !rows.some(row => String(row.booking_id) === String(code))) return rows;
  const [links] = await sequelize.query(
    "SELECT b.id AS booking_row, l.action, l.metadata FROM dtm_booking b LEFT JOIN dtm_booking_logs l " +
    "ON l.booking_id = b.id AND l.action IN ('REFUND_RECORDED','CANCELLED','CANCEL','CREDIT_REVERSED','HOST_CREDITED') " +
    "WHERE b.booking_id = :code AND b.space_owner_id = :owner",
    { replacements: { code, owner }, transaction },
  );
  if (new Set(links.map(row => Number(row.booking_row))).size < 2) return rows;
  const visits = hostRowVisits(links, rows);
  return rows.flatMap(row => {
    if (String(row.booking_id) !== String(code)) return [row];
    const visit = visits.get(Number(row.id));
    if (!visit) return [{ ...row, ownership_unconfirmed: true }];
    return visit === Number(id) ? [row] : [];
  });
}

module.exports = { scopeHostRows, hostRowVisits, metadataOf, correctionOf };
