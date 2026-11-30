const { sequelize } = require("../../bootstrap/database");
const { ledgerKey } = require("../bookings/bookings.helper");
const { hostRowVisits } = require("../bookings/bookings.host-rows");
const { hint } = require("./finance.helper");

/**
 * Resolves shared host codes only when the ledger entry has a recorded booking.
 *
 * @param {Map<object, object[]>} ambiguous - Ledger entries and their matching visits.
 * @param {Map<object, object>} result - The resolved entries for this page.
 * @returns {Promise<void>} Completes once the audit-backed matches have been added.
 */
async function matchHostAudit(ambiguous, result) {
  const ids = [...new Set([...ambiguous.values()].flatMap((bookings) => bookings.map((b) => Number(b.id))))];
  const [links] = await sequelize.query(
    `SELECT ${hint()} l.booking_id AS booking_row, l.action, l.metadata FROM dtm_booking_logs l
      WHERE l.booking_id IN (:ids) AND l.action IN ('REFUND_RECORDED','CANCELLED','CANCEL','CREDIT_REVERSED','HOST_CREDITED')`,
    { replacements: { ids } },
  );
  const visits = hostRowVisits(links, [...ambiguous.keys()]);
  for (const [row, candidates] of ambiguous) {
    const booking = candidates.find((b) => Number(b.id) === visits.get(Number(row.id)));
    if (booking) result.set(row, booking);
  }
}

/**
 * Resolves ledger references within the correct host or guest account. Shared
 * legacy public codes have no single visit unless a unique row can be identified.
 *
 * @param {object[]} rows - Ledger rows containing userid and booking_id.
 * @param {"host"|"guest"} role - The account that owns these ledger rows.
 * @returns {Promise<Map<object, object>>} The booking context for each linked row.
 */
async function bookingContexts(rows, role) {
  const linked = rows.filter((r) => Number(r.userid) > 0 && r.booking_id && String(r.booking_id) !== "0");
  const result = new Map();
  const owner = role === "host" ? "space_owner_id" : "user_id";
  const prefix = process.env.BOOKING_PREFIX || "500";
  for (let i = 0; i < linked.length; i += 500) {
    const batch = linked.slice(i, i + 500);
    const owners = [...new Set(batch.map((r) => Number(r.userid)))];
    const codes = [...new Set(batch.map((r) => String(r.booking_id)))];
    const ids = codes.filter((code) => code.startsWith(prefix) && /^[1-9]\d{0,9}$/.test(code.slice(prefix.length)))
      .map((code) => Number(code.slice(prefix.length)));
    const [bookings] = await sequelize.query(
      `SELECT ${hint()} b.id, b.booking_id, b.${owner} AS owner_id, b.space_id, b.booking_time_zone,
              s.state, s.latitude, s.longitude, h.usertimezone AS hostUserTimeZone
         FROM (
           SELECT id FROM dtm_booking WHERE id IN (:ids) AND ${owner} IN (:owners)
           UNION
           SELECT id FROM dtm_booking WHERE ${owner} IN (:owners) AND booking_id IN (:codes)
         ) matching JOIN dtm_booking b ON b.id = matching.id
         LEFT JOIN dtm_spaces s ON s.id = b.space_id LEFT JOIN dtm_user h ON h.id = s.userid`,
      { replacements: { ids: ids.length ? ids : [0], owners, codes } },
    );
    const byKey = new Map();
    for (const booking of bookings) {
      for (const code of new Set([String(booking.booking_id || ""), String(ledgerKey(booking))])) {
        const key = `${booking.owner_id}:${code}`;
        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key).push(booking);
      }
    }
    const ambiguous = new Map();
    for (const r of batch) {
      const candidates = byKey.get(`${r.userid}:${r.booking_id}`);
      if (candidates?.length === 1) result.set(r, candidates[0]);
      else if (candidates && role === "host") ambiguous.set(r, candidates);
    }
    if (ambiguous.size) await matchHostAudit(ambiguous, result);
  }
  return result;
}

module.exports = { bookingContexts };
