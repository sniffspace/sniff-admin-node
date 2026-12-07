// The rows a host's invoice is made from: the old InvoicePdf model's own queries
// (sniff-livewebsite-stage/modules/mod_admintransaction/model/InvoicePdf.php),
// run by node-admin on the same database, so the invoice carries the same data.
//
// The ledger's booking_date and paid_date are TIMESTAMPs, and the old site's connection reads them on
// Sydney time: its MONTH()/YEAR() name the Sydney month, and its invoice prints the Sydney day (a visit day it
// saved is Sydney midnight, 13:00 or 14:00 UTC the day before). This connection reads them in UTC, so the
// month is asked for as the UTC instants the Sydney month starts and ends at, and every date is printed on
// the Sydney clock (BUG-3326). dtm_booking.booking_date is a DATETIME, the same in every zone, and keeps
// the old query as it is.
//
// Two answers are taken from where the data lives now instead of copying an empty
// or masked value (memory admin-finance-payouts-sniffbank-decisions):
//   - the surname comes from the sign-in service (the local one is masked);
//   - the account's last digits come from the bank row's display copy (the old
//     model decrypts a local column that is empty on every account since 2025).
const { sequelize } = require("../../../bootstrap/database");
const { identity } = require("../../../services/identity.service");
const { positiveInt } = require("../../../config/env");
const { monthStartUtc, siteWallOf } = require("../../../helpers/clock.helper");

const hint = () => `/*+ MAX_EXECUTION_TIME(${positiveInt(process.env.LIST_QUERY_TIMEOUT_MS, 8000)}) */`;
/**
 * One host's Sydney month, as the replacements the ledger queries read.
 *
 * @param {number|string} hostId - The host.
 * @param {number|string} month - The month, 1-12.
 * @param {number|string} year - The year.
 * @returns {{hostId: number|string, startUtc: string, nextUtc: string}} The UTC instants the month starts and ends at.
 */
const sydneyMonth = (hostId, month, year) => {
  const m = Number(month);
  const y = Number(year);
  return { hostId, startUtc: monthStartUtc(y, m), nextUtc: m === 12 ? monthStartUtc(y + 1, 1) : monthStartUtc(y, m + 1) };
};
const text = (v) => (v === null || v === undefined ? null : String(v));

/** InvoicePdf::setData(): the host's rows of the booking month, with each booking's fees. */
const rowsOf = async (hostId, month, year) => {
  const [rows] = await sequelize.query(
    /* The old query, the month asked for as its Sydney instants (and the time-limit hint added): rows of the same day keep the order MySQL gives the old admin. */
    `SELECT ${hint()} t.userid, t.booking_id, t.type, t.description, t.amount, t.is_paid, t.booking_date, b.sniffspace_fee, b.service_fee, b.sub_total FROM \`dtm_transaction\` as t JOIN dtm_booking as b on t.booking_id=b.booking_id WHERE t.userid = :hostId AND (t.booking_date >= :startUtc AND t.booking_date < :nextUtc) AND t.booking_id != 0 GROUP BY t.id order by t.booking_date asc`,
    { replacements: sydneyMonth(hostId, month, year) },
  );
  return rows.map((r) => ({
    booking_id: text(r.booking_id),
    type: text(r.type),
    description: text(r.description),
    amount: text(r.amount),
    is_paid: text(r.is_paid),
    booking_date: siteWallOf(r.booking_date),
    sniffspace_fee: text(r.sniffspace_fee),
    service_fee: text(r.service_fee),
    sub_total: text(r.sub_total),
  }));
};

/** InvoicePdf::getHostData(), with the real surname. Null when it cannot be had (never a masked one). */
const hostOf = async (hostId) => {
  const [[u]] = await sequelize.query(`SELECT ${hint()} u.firstname, u.middlename, u.lastname, u.accountid, u.abn, u.business_name FROM dtm_user u WHERE u.id = :hostId`, {
    replacements: { hostId },
  });
  if (!u) return { ok: false, reason: "That host does not exist." };
  const found = await identity.lookup([hostId], { exact: true });
  const real = found.ok ? found.byId.get(Number(hostId)) : null;
  let surname = real && real.lastname && !real.unreadable ? String(real.lastname) : null;
  if (!surname && u.lastname !== null && u.lastname !== undefined && !String(u.lastname).includes("*")) surname = String(u.lastname);
  if (!surname) {
    return { ok: false, reason: found.ok ? "The host's real surname is not on file in the sign-in service, so the invoice was not made." : "The host's real name could not be loaded from the sign-in service right now, so the invoice was not made. Make it again in a moment." };
  }
  /* CASE WHEN middlename IS NULL THEN CONCAT(firstname, ' ', lastname) ELSE CONCAT(firstname, ' ', middlename, ' ', lastname) END - CONCAT with a NULL is NULL. */
  const first = u.firstname === null || u.firstname === undefined ? null : String(u.firstname);
  const name = first === null ? null : u.middlename === null || u.middlename === undefined ? `${first} ${surname}` : `${first} ${u.middlename} ${surname}`;
  return { ok: true, host: { host_name: name, account_no: text(u.accountid), abn: text(u.abn), business_name: text(u.business_name) } };
};

/** InvoicePdf::getHostSpaceAddress(): the address of each space booked that month (all bookings, as the old query). */
const addressesOf = async (hostId, month, year) => {
  const [rows] = await sequelize.query(
    `SELECT ${hint()} space_address FROM dtm_booking WHERE (MONTH(booking_date) = :month AND YEAR(booking_date) = :year) AND space_owner_id = :hostId
      GROUP BY space_id ORDER BY space_owner_id DESC`,
    { replacements: { hostId, month, year } },
  );
  return rows.map((r) => ({ space_address: text(r.space_address) }));
};

/** InvoicePdf::getPaymentData(): the paid date of the month's first paid credit, and the default account's last digits. */
const paymentOf = async (hostId, month, year) => {
  const [[p]] = await sequelize.query(
    `SELECT ${hint()} d.paid_date, w.display_data
       FROM dtm_transaction d, dtm_user AS u LEFT JOIN dtm_customer_withdraw_methods AS w ON w.userid = u.id AND w.is_default = '1'
      WHERE d.is_paid = '1' AND (d.booking_date >= :startUtc AND d.booking_date < :nextUtc) AND d.type = 'c' AND d.userid = u.id AND d.balance > 0 AND u.id = :hostId
      ORDER BY d.id ASC, w.id ASC LIMIT 1`,
    { replacements: sydneyMonth(hostId, month, year) },
  );
  if (!p) return null;
  let account = "";
  try {
    const display = typeof p.display_data === "string" ? JSON.parse(p.display_data) : p.display_data;
    account = display && display.account_number ? String(display.account_number).trim() : "";
  } catch {
    account = "";
  }
  return { paid_date: siteWallOf(p.paid_date), account_number: account };
};

/** InvoicePdf::getClosingBalance(): the month's last row - $0.00 once it is paid. */
const closingOf = async (hostId, month, year) => {
  const [[c]] = await sequelize.query(
    `SELECT ${hint()} is_paid, balance AS closing_balance FROM dtm_transaction
      WHERE userid = :hostId AND (booking_date >= :startUtc AND booking_date < :nextUtc) AND booking_id != 0 ORDER BY id DESC LIMIT 1`,
    { replacements: sydneyMonth(hostId, month, year) },
  );
  return c ? { is_paid: text(c.is_paid), closing_balance: text(c.closing_balance) } : null;
};

/** Everything the invoice model needs, or the reason it cannot be made. */
const invoiceData = async (hostId, month, year) => {
  const [rows, host, addresses, payment, closing] = await Promise.all([rowsOf(hostId, month, year), hostOf(hostId), addressesOf(hostId, month, year), paymentOf(hostId, month, year), closingOf(hostId, month, year)]);
  if (!host.ok) return { ok: false, reason: host.reason };
  return { ok: true, data: { rows, host: host.host, addresses, payment, closing } };
};

module.exports = { invoiceData, rowsOf, hostOf, addressesOf, paymentOf, closingOf };
