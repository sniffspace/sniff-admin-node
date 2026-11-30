// A host's monthly tax invoice, worked out exactly the way the old admin's
// InvoicePdf model does it (sniff-livewebsite-stage/modules/mod_admintransaction/
// model/InvoicePdf.php + pdf/transaction.php): the same rows, the same sums, the
// same words and number formats, the same rows per page. Owner, 2026-10-25:
// "same naam se same design same data se ... node way". This file is pure: the
// rows come from invoice.data.js (the model's own queries) and the drawing is
// invoice.pdf.js.
//
// Two places where the old model's answer had been broken since the Oct 2025
// privacy move, and are NOT copied (memory admin-finance-payouts-sniffbank-decisions):
//   - "Billed to" carries the host's real surname (the local copy is masked, "S*****");
//   - "Paid to bank account number ending" shows the last four digits (the old
//     model decrypts a local column that has been empty on every account since).
const { toDisplayText } = require("../../../helpers/storedText.helper");

const MONTHS = Object.freeze(["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]);
/* InvoicePdf::$firstPageMaxRow / $restPageMaxRow */
const FIRST_PAGE_MAX_ROW = 13;
const REST_PAGE_MAX_ROW = 23;

/** A stored DECIMAL ("12.50", "-3", null) as whole cents. */
const cents = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};
/** PHP sprintf("%.2f", ...) of a cents amount: "-20.00", "1699.00" (no thousands separator). */
const fixed = (c) => `${c < 0 ? "-" : ""}${Math.floor(Math.abs(c) / 100)}.${String(Math.abs(c) % 100).padStart(2, "0")}`;
/** date('d-m-Y', strtotime($stored)) of a stored "YYYY-MM-DD hh:mm:ss" text. */
const dmy = (stored) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(stored || ""));
  return m ? `${m[3]}-${m[2]}-${m[1]}` : "";
};
/** date('F d Y') of a Sydney day key "YYYY-MM-DD": "October 05 2026". */
const longDay = (dayKey) => {
  const [y, m, d] = String(dayKey).split("-").map(Number);
  return `${MONTHS[m - 1]} ${String(d).padStart(2, "0")} ${y}`;
};
/** What the old template prints for a stored text (HTML entities read, tags dropped). */
const plain = (value) => toDisplayText(value === null || value === undefined ? "" : String(value)).replace(/\s+/g, " ").trim();

/**
 * InvoicePdf::dataTable()'s page plan: how many rows each page holds.
 * Page 1 takes up to 13 rows, or - when there are more - 13 plus enough that the
 * totals never end up alone (up to 18); every later page takes up to 23.
 */
const pagePlan = (total) => {
  if (total === 0) return [0];
  const pages = [];
  let start = 0;
  let first = true;
  while (start < total) {
    let count;
    if (first) {
      if (total > FIRST_PAGE_MAX_ROW) {
        count = FIRST_PAGE_MAX_ROW;
        if (total - 18 > 1) {
          count += 5;
        } else {
          let addRow = 0;
          for (const c of [14, 15, 16, 17]) {
            if (total - c <= 0) break;
            if (total - c >= 1) addRow = c - FIRST_PAGE_MAX_ROW;
          }
          count += addRow;
        }
      } else count = total;
    } else count = total - (start + REST_PAGE_MAX_ROW) <= 0 ? total : start + REST_PAGE_MAX_ROW;
    pages.push(count - start);
    start = count;
    first = false;
  }
  return pages;
};

/** InvoicePdf::getHostSpaceAddress(): the one address of the month's spaces, or "Multiple Space". */
const spaceAddress = (addresses) => {
  const list = [];
  for (const row of addresses || []) {
    const original = row && row.space_address !== undefined && row.space_address !== null ? String(row.space_address) : "";
    // The old code compares the lower-cased text with the ORIGINAL texts kept so far - kept as it is.
    if (!list.includes(original.trim().toLowerCase())) list.push(original);
  }
  if (!list.length) return "";
  return list.length !== 1 ? "Multiple Space" : list[0];
};

/**
 * @param {object} data   what the old model's queries answer (invoice.data.js):
 *   rows      [{ booking_id, type, description, amount, booking_date, sniffspace_fee, service_fee, sub_total }]
 *   host      { host_name, account_no, abn, business_name } | null
 *   addresses [{ space_address }]
 *   payment   { paid_date, account_number } | null
 *   closing   { is_paid, closing_balance } | null
 * @param {{hostId: number, month: number, year: number, today: string}} at   today = Sydney day "YYYY-MM-DD"
 */
const buildInvoice = (data, { hostId, month, year, today }) => {
  const rows = (data.rows || []).map((r) => {
    const debit = String(r.type) === "d";
    const bookingFees = cents(r.sub_total) - cents(r.service_fee);
    const serviceFees = cents(r.sniffspace_fee);
    const hostPayable = cents(r.amount);
    const money = (c) => `${debit ? "-$" : "$"}${fixed(c)}`;
    return {
      debit,
      date: dmy(r.booking_date),
      booking: `Booking #${r.booking_id === null || r.booking_id === undefined ? "" : String(r.booking_id)}`,
      description: plain(r.description),
      bookingFees: money(bookingFees),
      serviceFees: money(serviceFees),
      hostPayable: money(hostPayable),
      sums: { bookingFees: debit ? -bookingFees : bookingFees, serviceFees: debit ? -serviceFees : serviceFees, hostPayable: debit ? -hostPayable : hostPayable },
    };
  });
  const totals = rows.reduce((t, r) => ({ bookingFees: t.bookingFees + r.sums.bookingFees, serviceFees: t.serviceFees + r.sums.serviceFees, hostPayable: t.hostPayable + r.sums.hostPayable }), { bookingFees: 0, serviceFees: 0, hostPayable: 0 });

  const host = data.host || {};
  const abn = plain(host.abn);
  const business = plain(host.business_name);
  const payment = data.payment || {};
  const account = String(payment.account_number || "").trim();
  const closing = data.closing && String(data.closing.is_paid) !== "1" ? cents(data.closing.closing_balance) : 0;
  const plan = pagePlan(rows.length);
  let at = 0;
  const pages = plan.map((n) => {
    const slice = rows.slice(at, at + n);
    at += n;
    return slice;
  });

  return {
    fileName: `invoice_${MONTHS[month - 1].toLowerCase()}_${year}_${hostId}`,
    statementPeriod: `${MONTHS[month - 1]} ${year}`,
    issued: longDay(today),
    host: {
      name: plain(host.host_name),
      address: plain(spaceAddress(data.addresses)),
      abnLine: abn ? `ABN: ${abn}` : "",
      businessLine: abn && business ? `Business Name: ${business}` : "",
      accountNo: host.account_no === null || host.account_no === undefined ? "" : String(host.account_no),
    },
    summary: [`Total Received: $${fixed(totals.bookingFees)}`, `Service Charge: $${fixed(totals.serviceFees)}`, `Host Payable: $${fixed(totals.hostPayable)}`],
    pages,
    empty: rows.length === 0,
    totalsRow: { bookingFees: `$${fixed(totals.bookingFees)}`, serviceFees: `$${fixed(totals.serviceFees)}`, hostPayable: `$${fixed(totals.hostPayable)}` },
    paymentLines: [
      `Payment Date: ${payment.paid_date ? dmy(payment.paid_date) : "pending"}`,
      `Payment Amount: $${fixed(totals.hostPayable)}`,
      `Paid to bank account number ending: ${account ? `******${account.slice(-4)}` : ""}`,
      `Closing balance: $${fixed(closing)}`,
    ],
    totals,
  };
};

module.exports = { buildInvoice, pagePlan, spaceAddress, fixed, dmy, longDay, MONTHS, FIRST_PAGE_MAX_ROW, REST_PAGE_MAX_ROW };
