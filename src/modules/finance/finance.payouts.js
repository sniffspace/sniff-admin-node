// Finance -> Host payouts: what each host is owed for a month, "Mark as paid"
// (one host or several), the invoice file and the payout email. It replaces the
// old admin's mod_admintransaction "Host payment" / "Host completed payment"
// pages; the settlement follows the app's own payout rule (sniff-node
// finance.helper payoutSingleHost): credits of the booking month, debits of the
// (Sydney) month they were made, paid = credits - debits and never below $0 - the
// owner's choice over the old admin's |credits - debits| (memory
// admin-finance-payouts-sniffbank-decisions). The money itself is moved by the
// team by bank transfer; this records it.
const { sequelize } = require("../../bootstrap/database");
const lockHelper = require("../../helpers/lock.helper");
const log = require("../../helpers/log.helper");
const { utcNow, siteDayOf } = require("../../helpers/clock.helper");
const { spaceTime } = require("../../helpers/space-time.helper");
const { bookingContexts } = require("./finance.booking-context");
const { identity } = require("../../services/identity.service");
const { ok, fail, hint, cents, dollars, insertIdOf, affectedOf, Refused, monthWindow, isFuture, fingerprint, isoOf, siteWallIso } = require("./finance.helper");
const { bankChange, maskedBank } = require("./finance.bank-change");
const { numberMatches, cleanSearch, wordsWithPeople, anywhere, isNumber } = require("../../helpers/search.helper");
const invoice = require("./invoice/invoice.file");
const mail = require("./finance.payout-mail");

/* Live's own wording for the payout row (mod_admintransaction mark_paid, app payoutSingleHost). */
const PAYOUT_DESCRIPTION = "Sniffspace transferred balance to your bank account";
const BUSY = "Someone else is paying this host right now. Please try again in a moment.";

const BOOKING_ROW = "t.booking_id <> '0'";
/* BUG-3326: booking_date is a TIMESTAMP holding a real instant (the old site saved Sydney midnight, the app
   00:00 UTC of the visit day), so a credit belongs to the Sydney month of that instant, [startUtc, nextUtc) -
   the month the old admin paid it in and its invoice lists it under. */
const CREDIT_IN = "(t.type = 'c' AND t.booking_date >= :startUtc AND t.booking_date < :nextUtc)";
/* The app's frame for a debit's month (BUG-2126/2399): created_date in the row's own zone; no zone = no shift. */
const SHIFTED = "(t.created_date + INTERVAL CAST(COALESCE(NULLIF(t.user_time_zone, ''), '0') AS SIGNED) MINUTE)";
/* A reversal or correction carries its original's visit day in booking_date (finance.correction), so it follows that day's month. */
const CORRECTION_ROW = "(t.description LIKE 'Reversal of transaction #%.%' OR t.description LIKE 'Correction of transaction #%.%')";
const DEBIT_IN = `(t.type = 'd' AND CASE WHEN ${CORRECTION_ROW} THEN (t.booking_date >= :startUtc AND t.booking_date < :nextUtc) ELSE (${SHIFTED} >= :start AND ${SHIFTED} < :next) END)`;
const IN_MONTH = `(${CREDIT_IN} OR ${DEBIT_IN})`;

/**
 * The replacements IN_MONTH reads, for one month.
 *
 * @param {ReturnType<typeof monthWindow>} win - The month.
 * @returns {{start: string, next: string, startUtc: string, nextUtc: string}} Its bounds in both frames.
 */
const monthParams = (win) => ({ start: win.start, next: win.next, startUtc: win.startUtc, nextUtc: win.nextUtc });

const SUMS = `
  SUM(CASE WHEN ${CREDIT_IN} THEN 1 ELSE 0 END) AS c_n, SUM(CASE WHEN ${CREDIT_IN} THEN t.amount ELSE 0 END) AS c_sum,
  SUM(CASE WHEN ${CREDIT_IN} THEN t.id ELSE 0 END) AS c_ids, MAX(CASE WHEN ${CREDIT_IN} THEN t.id END) AS c_max,
  SUM(CASE WHEN ${DEBIT_IN} THEN 1 ELSE 0 END) AS d_n, SUM(CASE WHEN ${DEBIT_IN} THEN t.amount ELSE 0 END) AS d_sum,
  SUM(CASE WHEN ${DEBIT_IN} THEN t.id ELSE 0 END) AS d_ids, MAX(CASE WHEN ${DEBIT_IN} THEN t.id END) AS d_max`;

/** What a host's unpaid month adds up to, and the fingerprint "Mark as paid" must quote. */
const settle = (hostId, win, s) => {
  const creditCents = cents(s.c_sum);
  const debitCents = cents(s.d_sum);
  return {
    credit_rows: Number(s.c_n || 0),
    debit_rows: Number(s.d_n || 0),
    credits_cents: creditCents,
    debits_cents: debitCents,
    to_pay_cents: Math.max(creditCents - debitCents, 0),
    fingerprint: fingerprint("payout", Number(hostId), win.month, win.year, Number(s.c_n || 0), creditCents, Number(s.c_ids || 0), Number(s.c_max || 0), Number(s.d_n || 0), debitCents, Number(s.d_ids || 0), Number(s.d_max || 0)),
  };
};

/* ---------------- who the hosts are ---------------- */

/** Names (real surnames), contact, account number, spaces and bank-on-file for a set of hosts. */
const hostsInfo = async (ids, revealed = false) => {
  if (!ids.length) return { byId: new Map(), notice: null };
  const [rows] = await sequelize.query(
    `SELECT ${hint()} u.id, u.firstname, u.lastname AS masked_lastname, u.email AS masked_email, u.mobile AS masked_mobile, u.accountid,
            (SELECT GROUP_CONCAT(s.name ORDER BY s.id SEPARATOR ', ') FROM dtm_spaces s WHERE s.userid = u.id) AS spaces,
            w.id AS bank_id, w.created_date AS bank_created, w.updated_date AS bank_updated, w.display_data AS bank_display
       FROM dtm_user u
       LEFT JOIN dtm_customer_withdraw_methods w ON w.id = (SELECT MIN(w2.id) FROM dtm_customer_withdraw_methods w2 WHERE w2.userid = u.id AND w2.is_default = '1')
      WHERE u.id IN (:ids)`,
    { replacements: { ids } },
  );
  /* CHANGE-2820 - real surname / email / mobile only after the access code; the main table's masked copies otherwise. */
  const found = revealed ? await identity.lookup(ids) : null;
  const real = (id) => (revealed && found && found.ok ? found.byId.get(Number(id)) : null);
  const now = new Date();
  const byId = new Map(
    rows.map((r) => {
      const who = real(r.id);
      /* The old page flagged "Bank details updated" for a month after a change: a reason to check before paying. */
      const change = r.bank_id ? bankChange(r.bank_created, r.bank_updated, now) : { changed: false, changed_at: null };
      return [
        Number(r.id),
        {
          id: Number(r.id),
          name: revealed
            ? [String(r.firstname || "").trim(), who && who.lastname].filter(Boolean).join(" ") || `Host ${r.id}`
            : [String(r.firstname || "").trim(), r.masked_lastname].filter(Boolean).join(" ") || `Host ${r.id}`,
          email: revealed ? (who ? who.email || null : null) : r.masked_email || null,
          mobile: revealed ? (who ? who.mobile || null : null) : r.masked_mobile || null,
          identity: !revealed ? "masked" : !found || !found.ok ? "unavailable" : who ? "ok" : "missing",
          account_no: r.accountid === null || r.accountid === undefined ? "" : String(r.accountid),
          spaces: r.spaces ? String(r.spaces) : "",
          bank: { on_file: Boolean(r.bank_id), changed_recently: change.changed, changed_at: change.changed_at, masked: r.bank_id ? maskedBank(r.bank_display) : null },
        },
      ];
    }),
  );
  return { byId, notice: revealed && found && !found.ok ? "Real names and contact details could not be loaded from the sign-in service right now." : null };
};

/* ---------------- the month list ---------------- */

const SORTS = Object.freeze({ amount_cents: true, name: true, host_id: true, paid_at: true, credits_cents: true, debits_cents: true, spaces: true, invoice: true, bank: true, status: true });

/**
 * What a paid month still needs, the most pressing first (owner, 3 Dec 2026: row colours on Host completed
 * payments): rows added after it was paid that are not settled yet, no invoice file where the host's app
 * reads it, settled at $0.00 (the debits were as large as the credits, so nothing was transferred), or paid.
 *
 * @param {number} amountCents - What was settled.
 * @param {boolean} invoiceExists - Whether the month's invoice file is in the invoice folder.
 * @param {boolean} moreToSettle - Whether the host also has unpaid rows in the same month.
 * @returns {"more_to_settle"|"no_invoice"|"zero"|"paid"} The month's state.
 */
const paidStatus = (amountCents, invoiceExists, moreToSettle) =>
  moreToSettle ? "more_to_settle" : !invoiceExists ? "no_invoice" : amountCents === 0 ? "zero" : "paid";

/** A host's bank account for a payout, as the list shows it: on file, changed in the last month, or missing. */
const bankState = (bank) => (!bank.on_file ? "missing" : bank.changed_recently ? "changed" : "ready");

/* Each status sorts in the order its colour key lists it. */
const BANK_RANK = Object.freeze({ ready: 0, changed: 1, missing: 2 });
const STATUS_RANK = Object.freeze({ paid: 0, zero: 1, no_invoice: 2, more_to_settle: 3 });

/* The value each column sorts by; null is a value that is not there, which goes last whichever way the column sorts. */
const SORT_VALUE = Object.freeze({
  amount_cents: (r) => r.amount_cents,
  credits_cents: (r) => r.credits_cents,
  debits_cents: (r) => r.debits_cents,
  name: (r) => r.host.name,
  host_id: (r) => r.id,
  spaces: (r) => r.host.spaces || null,
  paid_at: (r) => (r.paid_at && Number.isFinite(Date.parse(r.paid_at)) ? Date.parse(r.paid_at) : null),
  invoice: (r) => (r.invoice.exists ? 0 : 1),
  bank: (r) => BANK_RANK[bankState(r.host.bank)],
  status: (r) => (r.status ? STATUS_RANK[r.status] : null),
});

// One collator, made once: localeCompare with a locale builds a new one for every comparison (about 3 ms
// a sort on a 47-host month); the order is the same.
const NAME_ORDER = new Intl.Collator("en-AU", { sensitivity: "base" });

/**
 * Sorts a month's rows by one column: a missing value last in both directions, the host id settling a tie,
 * so a page never repeats or skips a host.
 *
 * @param {object[]} rows - The month's rows.
 * @param {string} sort - A key of SORTS (anything else sorts by the amount).
 * @param {"asc"|"desc"} order - The direction.
 * @returns {object[]} The same rows, sorted.
 */
const sortRows = (rows, sort, order) => {
  const dir = order === "asc" ? 1 : -1;
  const value = SORT_VALUE[sort] || SORT_VALUE.amount_cents;
  return rows.sort((a, b) => {
    const x = value(a);
    const y = value(b);
    if (x === null || y === null) {
      if (x !== y) return x === null ? 1 : -1;
    } else {
      const c = typeof x === "string" ? NAME_ORDER.compare(x, y) : x - y;
      if (c) return c * dir;
    }
    return (a.id - b.id) * dir;
  });
};

/**
 * Every host with something for the month: to pay (unpaid rows) or paid (rows marked paid).
 * Hosts per month are few (live: 30-60), so they are summed in one pass and sorted here.
 */
/**
 * Keeps the hosts that every word of the search matches (owner, 18 Dec 2026). A number word is the host's id or
 * account number in full or in part. Any other word is found anywhere in the first name, or in the real surname, email or
 * mobile through the identity index.
 *
 * @param {number[]} hostIds - The hosts of the month, in their order.
 * @param {string} search - The text typed.
 * @returns {Promise<{ids: number[], notice: string|null}>} The hosts kept, in the same order, and the notice when
 *   the identity index could not answer.
 */
const hostsMatching = async (hostIds, search) => {
  const { words, unavailable } = await wordsWithPeople(cleanSearch(search), (text) => identity.search(text, { names: true }));
  let kept = hostIds;
  for (const word of words) {
    if (!kept.length) break;
    const match = new Set((word.people || []).map(Number));
    const [hits] = isNumber(word.text)
      ? await sequelize.query(`SELECT ${hint()} id FROM dtm_user WHERE id IN (:ids) AND (${numberMatches(["id", "accountid"], ":num", ":like").join(" OR ")})`,
        { replacements: { ids: kept, num: Number(word.text), like: anywhere(word.text) } })
      : await sequelize.query(`SELECT ${hint()} id FROM dtm_user WHERE id IN (:ids) AND firstname LIKE :like COLLATE utf8mb4_unicode_ci`, { replacements: { ids: kept, like: anywhere(word.text) } });
    hits.forEach((h) => match.add(Number(h.id)));
    kept = kept.filter((id) => match.has(id));
  }
  return { ids: kept, notice: unavailable ? "Search by email, mobile or surname is not available right now." : null };
};

const list = async (q, paging, revealed = false) => {
  const win = monthWindow(q.month, q.year);
  const state = q.state === "paid" ? "paid" : "to_pay";
  const params = monthParams(win);
  const [[unpaid], [paid]] = await Promise.all([
    sequelize.query(`SELECT ${hint()} t.userid, ${SUMS} FROM dtm_transaction t WHERE t.is_paid = '0' AND ${BOOKING_ROW} AND ${IN_MONTH} GROUP BY t.userid`, { replacements: params }),
    sequelize.query(`SELECT ${hint()} t.userid, ${SUMS}, MAX(t.paid_date) AS paid_at FROM dtm_transaction t WHERE t.is_paid = '1' AND ${BOOKING_ROW} AND ${IN_MONTH} GROUP BY t.userid`, { replacements: params }),
  ]);
  const chosen = state === "paid" ? paid : unpaid;
  const stillToSettle = new Set(unpaid.map((r) => Number(r.userid)));
  let hostIds = chosen.map((r) => Number(r.userid));
  let notice = null;
  if (q.search) {
    const found = await hostsMatching(hostIds, q.search);
    hostIds = found.ids;
    notice = found.notice;
  }
  const info = await hostsInfo(hostIds, revealed);
  const files = await Promise.all(hostIds.map((id) => invoice.fileState(id, win.month, win.year)));
  const fileOf = new Map(hostIds.map((id, k) => [id, files[k]]));
  const rowFor = (id) => {
    const s = chosen.find((r) => Number(r.userid) === id);
    const sums = settle(id, win, s);
    const host = info.byId.get(id) || { id, name: `Host ${id}`, email: null, mobile: null, account_no: "", spaces: "", bank: { on_file: false, changed_recently: false, changed_at: null } };
    const file = fileOf.get(id);
    return {
      id,
      host,
      credit_rows: sums.credit_rows,
      debit_rows: sums.debit_rows,
      credits_cents: sums.credits_cents,
      debits_cents: sums.debits_cents,
      amount_cents: sums.to_pay_cents,
      fingerprint: state === "to_pay" ? sums.fingerprint : null,
      paid_at: state === "paid" ? siteWallIso(s.paid_at) : null,
      invoice: { exists: file.exists, name: file.name, made_at: file.made_at },
      can_pay: state === "to_pay" && !isFuture(win.month, win.year) && (sums.to_pay_cents === 0 || host.bank.on_file),
      status: state === "paid" ? paidStatus(sums.to_pay_cents, file.exists, stillToSettle.has(id)) : null,
    };
  };
  let rows = sortRows(hostIds.map(rowFor), paging.sort, paging.order);
  const total = rows.length;
  const summary = {
    hosts: total,
    amount_cents: rows.reduce((n, r) => n + r.amount_cents, 0),
    without_bank: rows.filter((r) => r.amount_cents > 0 && !r.host.bank.on_file).length,
    to_pay_hosts: unpaid.length,
    paid_hosts: paid.length,
  };
  rows = rows.slice(paging.offset, paging.offset + paging.limit);
  return { rows, total, summary, month: { month: win.month, year: win.year, label: win.label, future: isFuture(win.month, win.year) }, identity_revealed: revealed, notice: notice || info.notice };
};

/* ---------------- one host's month ---------------- */

const detail = async (hostId, month, year, revealed = false) => {
  const win = monthWindow(month, year);
  const [[exists]] = await sequelize.query(`SELECT ${hint()} id FROM dtm_user WHERE id = :hostId`, { replacements: { hostId } });
  if (!exists) return fail(404, "not_found", "That host does not exist.");
  const params = { hostId, ...monthParams(win) };
  const [[rows], [[unpaidSums]], [[paidSums]]] = await Promise.all([
    sequelize.query(
      `SELECT ${hint()} t.id, t.userid, t.type, t.booking_id, t.description, t.amount, t.liablities_amount, t.balance, t.is_paid, t.paid_date, t.booking_date, t.created_date
         FROM dtm_transaction t WHERE t.userid = :hostId AND ${BOOKING_ROW} AND ${IN_MONTH} ORDER BY t.id ASC`,
      { replacements: params },
    ),
    sequelize.query(`SELECT ${hint()} ${SUMS} FROM dtm_transaction t WHERE t.userid = :hostId AND t.is_paid = '0' AND ${BOOKING_ROW} AND ${IN_MONTH}`, { replacements: params }),
    sequelize.query(`SELECT ${hint()} ${SUMS}, MAX(t.paid_date) AS paid_at FROM dtm_transaction t WHERE t.userid = :hostId AND t.is_paid = '1' AND ${BOOKING_ROW} AND ${IN_MONTH}`, { replacements: params }),
  ]);
  const [info, bookings] = await Promise.all([hostsInfo([hostId], revealed), bookingContexts(rows, "host")]);
  const host = info.byId.get(Number(hostId));
  const toPay = settle(hostId, win, unpaidSums || {});
  const settled = settle(hostId, win, paidSums || {});
  const file = await invoice.fileState(hostId, month, year);
  return ok("Host payout", "host_payout", {
    month: { month, year, label: win.label, future: isFuture(month, year) },
    host,
    rows: rows.map((r) => ({
      id: Number(r.id),
      type: r.type === "d" ? "debit" : "credit",
      description: String(r.description || ""),
      amount_cents: cents(r.amount),
      liability_cents: cents(r.liablities_amount),
      booking: { code: String(r.booking_id || ""), id: Number(bookings.get(r)?.id) || null },
      booking_date: siteDayOf(r.booking_date),
      created_at: isoOf(r.created_date),
      created_space_time: spaceTime(r.created_date, bookings.get(r)),
      paid_space_time: spaceTime(r.paid_date, bookings.get(r)),
      paid: String(r.is_paid) === "1",
      paid_at: siteWallIso(r.paid_date),
    })),
    to_pay: { ...toPay, can_pay: toPay.credit_rows + toPay.debit_rows > 0 && !isFuture(month, year) && (toPay.to_pay_cents === 0 || host.bank.on_file) },
    paid: { credit_rows: settled.credit_rows, debit_rows: settled.debit_rows, credits_cents: settled.credits_cents, debits_cents: settled.debits_cents, amount_cents: settled.to_pay_cents },
    invoice: { exists: file.exists, name: file.name, made_at: file.made_at, size: file.size },
    identity_revealed: revealed,
    notice: info.notice,
  });
};

/* ---------------- the bank account to pay into ---------------- */

/**
 * The host's real bank details (the default account first), for the person
 * paying. Logged. CHANGE-2820 - the old admin asked for its own access code
 * here (admin_bankaccess_code); the same gate applies, so a session that has
 * not entered a code is told to, and nothing is read from the sign-in service.
 */
const bank = async (hostId, actor, revealed = true) => {
  if (!revealed) {
    return fail(403, "identity_locked", "Enter your access code to see bank details.");
  }
  const [accounts] = await sequelize.query(`SELECT ${hint()} w.id, w.is_default, w.method_code, w.created_date, w.updated_date FROM dtm_customer_withdraw_methods w WHERE w.userid = :hostId ORDER BY w.is_default DESC, w.id ASC`, {
    replacements: { hostId },
  });
  if (!accounts.length) return ok("No bank account", "host_bank", { rows: [], notice: "This host has no bank account on file." });
  const found = await identity.bankDetails(hostId, accounts.map((a) => a.id));
  if (!found.ok) {
    return fail(503, "bank_unavailable", found.reason === "not_configured" ? "Bank details come from the sign-in service, which is not set up on this server yet." : "Bank details could not be loaded from the sign-in service right now. Try again shortly.");
  }
  const rows = accounts.map((a) => {
    const d = found.byBankId.get(Number(a.id));
    const state = !d ? "missing" : d.unreadable ? "unreadable" : "ok";
    return {
      id: Number(a.id),
      is_default: String(a.is_default) === "1",
      state,
      account_holder_name: state === "ok" ? d.account_holder_name || "" : null,
      bank_name: state === "ok" ? d.bank_name || "" : null,
      bsb_code: state === "ok" ? d.bsb_code || "" : null,
      account_number: state === "ok" ? d.account_number || "" : null,
      updated_at: isoOf(a.updated_date),
    };
  });
  await log.writeActivity({ user: actor.user, logType: "Host bank details viewed", description: `Bank details of host ${hostId} viewed for a payout (${rows.length} account${rows.length === 1 ? "" : "s"})`, newData: { host: Number(hostId), accounts: rows.map((r) => r.id) } });
  return ok("Bank details", "host_bank", { rows, notice: null });
};

/* ---------------- Mark as paid ---------------- */

/**
 * Settles one host's month: marks the month's unpaid rows paid, writes the payout
 * row when there is money to transfer, then makes the invoice and emails the host.
 * Only rows that are still unpaid change, so a second click (or a second admin)
 * changes nothing and sends nothing.
 */
const markPaid = async (hostId, body, actor) => {
  const { month, year } = body;
  if (isFuture(month, year)) return fail(400, "future_month", "That month has not started yet, so nothing can be paid for it.");
  const win = monthWindow(month, year);
  const adminName = log.displayName(actor.user) || `Admin ${actor.id}`;
  const outcome = await lockHelper.withNamedLocks([`wallet:host:${Number(hostId)}`], BUSY, async () => {
    try {
      return await sequelize.transaction(async (transaction) => {
        const [[host]] = await sequelize.query("SELECT u.id, u.firstname FROM dtm_user u WHERE u.id = :hostId", { replacements: { hostId }, transaction });
        if (!host) throw new Refused(fail(404, "not_found", "That host does not exist."));
        const [rows] = await sequelize.query(
          `SELECT t.id, t.type, t.amount FROM dtm_transaction t WHERE t.userid = :hostId AND t.is_paid = '0' AND ${BOOKING_ROW} AND ${IN_MONTH} ORDER BY t.id FOR UPDATE`,
          { replacements: { hostId, ...monthParams(win) }, transaction },
        );
        if (!rows.length) throw new Refused(fail(409, "already_paid", `${win.label} is already marked as paid for this host - nothing was changed and no email was sent.`));
        const credits = rows.filter((r) => r.type === "c");
        const debits = rows.filter((r) => r.type === "d");
        const sums = settle(hostId, win, {
          c_n: credits.length,
          c_sum: credits.reduce((n, r) => n + cents(r.amount), 0) / 100,
          c_ids: credits.reduce((n, r) => n + Number(r.id), 0),
          c_max: credits.length ? Math.max(...credits.map((r) => Number(r.id))) : 0,
          d_n: debits.length,
          d_sum: debits.reduce((n, r) => n + cents(r.amount), 0) / 100,
          d_ids: debits.reduce((n, r) => n + Number(r.id), 0),
          d_max: debits.length ? Math.max(...debits.map((r) => Number(r.id))) : 0,
        });
        if (sums.fingerprint !== body.fingerprint) {
          throw new Refused(fail(409, "changed", `This host's ${win.label} has changed since you opened it (a booking was completed or cancelled). Please look at it again before paying.`));
        }
        const pay = sums.to_pay_cents;
        if (pay > 0) {
          const [[account]] = await sequelize.query("SELECT w.id FROM dtm_customer_withdraw_methods w WHERE w.userid = :hostId AND w.is_default = '1' ORDER BY w.id LIMIT 1", { replacements: { hostId }, transaction });
          if (!account) throw new Refused(fail(409, "no_bank", "This host has no bank account on file, so the money cannot have been transferred. Ask them to add one in the app first."));
        }
        /* The real moment, as the old admin's Sydney session stores it (BUG-3326): its invoice prints this as the Sydney day it was paid. */
        const paidAt = utcNow();
        const ids = rows.map((r) => Number(r.id));
        const marked = await sequelize.query("UPDATE dtm_transaction SET is_paid = '1', paid_date = :paidAt WHERE id IN (:ids) AND is_paid = '0'", { replacements: { paidAt, ids }, transaction });
        if (affectedOf(marked) !== ids.length) throw new Refused(fail(409, "changed", "Someone else changed this host's month at the same moment. Please look at it again."));
        let payoutRow = null;
        let balanceCents = null;
        if (pay > 0) {
          const [[last]] = await sequelize.query("SELECT t.balance FROM dtm_transaction t WHERE t.userid = :hostId ORDER BY t.id DESC LIMIT 1 FOR UPDATE", { replacements: { hostId }, transaction });
          /* No floor on the host side: a negative records an over-payment (the app's own payout rule). */
          balanceCents = cents(last && last.balance) - pay;
          payoutRow = insertIdOf(
            await sequelize.query(
              `INSERT INTO dtm_transaction (userid, booking_id, type, description, amount, liablities_amount, balance, is_paid, booking_date, created_date, user_time_zone)
               VALUES (:hostId, '0', 'd', :description, :amount, 0, :balance, '0', :bookingDate, :createdDate, '1')`,
              { replacements: { hostId, description: PAYOUT_DESCRIPTION, amount: dollars(pay), balance: dollars(balanceCents), bookingDate: paidAt, createdDate: paidAt }, transaction },
            ),
          );
        }
        return ok("Paid", "payout_marked_paid", { host_id: Number(hostId), firstname: host.firstname || "", amount_cents: pay, credits_cents: sums.credits_cents, debits_cents: sums.debits_cents, rows: ids.length, payout_row: payoutRow, balance_cents: balanceCents, paid_at: paidAt });
      });
    } catch (error) {
      if (error instanceof Refused) return error.answer;
      throw error;
    }
  });
  if (outcome.status !== "1") return outcome;
  const d = outcome.data;

  /* After the commit: the site log, the invoice, the email. None of them can undo or fail the payment. */
  await log.writeActivity({
    user: actor.user,
    logType: "Host Payout Marked Paid",
    description: `${win.label} payout of $${dollars(d.amount_cents)} for host ${d.host_id} marked as paid by ${adminName}${body.reference ? ` (transfer reference ${body.reference})` : ""}: ${d.rows} row${d.rows === 1 ? "" : "s"} paid${d.amount_cents === 0 ? ", nothing to transfer (the debits were as large as the credits)" : ""}.`,
    newData: { host: d.host_id, month, year, amount: dollars(d.amount_cents), credits: dollars(d.credits_cents), debits: dollars(d.debits_cents), rows: d.rows, payout_row: d.payout_row, reference: body.reference || "", note: body.note || "" },
  }).catch((error) => console.error("[finance] payout log not written:", error.message));
  const made = await invoice.makeInvoice(d.host_id, month, year);
  const email = d.amount_cents > 0 ? await mail.sendPayoutEmail({ hostId: d.host_id, firstname: d.firstname, amountCents: d.amount_cents, invoiceUrl: made.made ? made.url : "" }) : { sent: false, skipped: true, reason: "nothing_transferred" };
  const parts = [
    d.amount_cents > 0 ? `${win.label} is marked as paid: $${dollars(d.amount_cents)}.` : `${win.label} is marked as paid: there was nothing to transfer (the debits were as large as the credits).`,
    made.made ? "The invoice is made." : `The invoice could not be made: ${made.reason}`,
  ];
  return ok(parts.join(" "), "payout_marked_paid", {
    host_id: d.host_id,
    month,
    year,
    amount_cents: d.amount_cents,
    rows: d.rows,
    payout_row: d.payout_row,
    paid_at: d.paid_at,
    invoice: { made: made.made, reason: made.reason, name: made.name || invoice.fileNameOf(d.host_id, month, year), url: made.url || "" },
    email,
  });
};

/** "Mark selected as paid": the single action, one host after another; each host stands alone. */
const markPaidMany = async (body, actor) => {
  const results = [];
  for (const h of body.hosts) {
    const r = await markPaid(h.id, { month: body.month, year: body.year, fingerprint: h.fingerprint, reference: body.reference, note: body.note }, actor);
    results.push({ host_id: h.id, status: r.status === "1" ? "paid" : r.type, message: r.message, amount_cents: r.status === "1" ? r.data.amount_cents : 0, invoice: r.status === "1" ? r.data.invoice : null, email: r.status === "1" ? r.data.email : null });
  }
  const paid = results.filter((r) => r.status === "paid");
  const total = paid.reduce((n, r) => n + r.amount_cents, 0);
  const others = results.length - paid.length;
  const message = `${paid.length} host${paid.length === 1 ? "" : "s"} marked as paid ($${dollars(total)}).${others ? ` ${others} not changed - see each one below.` : ""}`;
  return ok(message, "payouts_marked_paid", { results, paid: paid.length, not_changed: others, amount_cents: total });
};

/* ---------------- the invoice ---------------- */

/** Makes the invoice file again for a month that has been paid (e.g. a missing or old file). */
const remakeInvoice = async (hostId, body, actor) => {
  const win = monthWindow(body.month, body.year);
  const [[paidRows]] = await sequelize.query(`SELECT ${hint()} COUNT(*) AS n FROM dtm_transaction t WHERE t.userid = :hostId AND t.is_paid = '1' AND ${BOOKING_ROW} AND ${IN_MONTH}`, {
    replacements: { hostId, ...monthParams(win) },
  });
  if (!Number(paidRows && paidRows.n)) return fail(409, "not_paid", `Nothing has been paid for ${win.label} yet, so there is no invoice to make.`);
  const made = await invoice.makeInvoice(hostId, body.month, body.year);
  if (!made.made) return fail(503, "invoice_not_made", `The invoice could not be made: ${made.reason}`);
  await log.writeActivity({ user: actor.user, logType: "Host Invoice Made", description: `Invoice for ${win.label} made again for host ${hostId} (${made.name})`, newData: { host: Number(hostId), month: body.month, year: body.year, file: made.name } });
  return ok(`The ${win.label} invoice is made.`, "invoice_made", { name: made.name, size: made.size, url: made.url || "" });
};

/** The saved invoice file, to view; null when it has not been made. */
const invoiceFile = async (hostId, month, year) => {
  const state = await invoice.fileState(hostId, month, year);
  return state.exists ? state : null;
};

/* ---------------- CSV ---------------- */

const csvCell = (value) => {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
};
const csvLine = (cells) => `${cells.map(csvCell).join(",")}\r\n`;

/**
 * The month's hosts as CSV - live's export columns. Bank details only for someone
 * who may pay (finance.payout), read from the sign-in service; the export is logged.
 */
const exportCsv = async (q, actor, canSeeBank) => {
  /* canSeeBank is already (finance.payout AND access code entered). The hosts are listed masked, as every
     list and export is (owner, 26 Nov 2026); only the bank columns are read per host after the code. */
  const result = await list({ ...q }, { offset: 0, limit: 100000, sort: "amount_cents", order: "desc" }, false);
  if (!result.total) return fail(404, "empty", "No hosts match, so there is nothing to export.");
  const head = ["Host ID", "Account Id", "Name", "Email", "Mobile", "Spaces", q.state === "paid" ? "Paid ($)" : "To pay ($)", "Credits ($)", "Debits ($)", "Bank on file"];
  if (canSeeBank) head.push("Account Holder Name", "Bank Name", "BSB Code", "Account Number");
  let out = `﻿${csvLine(head)}`;
  let banks = 0;
  for (const r of result.rows) {
    const cells = [r.id, r.host.account_no, r.host.name, r.host.email, r.host.mobile, r.host.spaces, dollars(r.amount_cents), dollars(r.credits_cents), dollars(r.debits_cents), r.host.bank.on_file ? "Yes" : "No"];
    if (canSeeBank) {
      let d = null;
      if (r.host.bank.on_file) {
        /* The host's default account, then one encryption-service read for it (owner: bank details per host, after the code). */
        const [[w]] = await sequelize.query("SELECT MIN(id) AS id FROM dtm_customer_withdraw_methods WHERE userid = :id AND is_default = '1'", { replacements: { id: r.id } });
        const found = w && w.id ? await identity.bankDetails(r.id, [w.id]) : { ok: false };
        if (found.ok) {
          d = found.byBankId.get(Number(w.id));
          if (d && !d.unreadable) banks += 1;
        }
      }
      cells.push(d && !d.unreadable ? d.account_holder_name : "", d && !d.unreadable ? d.bank_name : "", d && !d.unreadable ? d.bsb_code : "", d && !d.unreadable ? d.account_number : "");
    }
    out += csvLine(cells);
  }
  await log.writeActivity({
    user: actor.user,
    logType: "Host payouts exported",
    description: `Host payouts for ${result.month.label} (${q.state === "paid" ? "paid" : "to pay"}) exported to CSV: ${result.rows.length} hosts${canSeeBank ? `, bank details of ${banks}` : ", without bank details"}`,
    newData: { month: q.month, year: q.year, state: q.state || "to_pay", hosts: result.rows.length, bank_details: canSeeBank ? banks : 0 },
  });
  return ok("Export", "payouts_export", { csv: out, file: `sniffspace-host-payouts-${q.year}-${String(q.month).padStart(2, "0")}-${q.state === "paid" ? "paid" : "to-pay"}.csv` });
};

module.exports = { list, detail, hostsMatching, bank, markPaid, markPaidMany, remakeInvoice, invoiceFile, exportCsv, SORTS, paidStatus, sortRows, PAYOUT_DESCRIPTION, settle, IN_MONTH, BOOKING_ROW };
