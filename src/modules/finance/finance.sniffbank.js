// Finance -> SniffBank: the guests' wallets (dtm_dog_transaction). Balances, every
// movement, one guest's history, and the two things the team does by hand - add a
// Sniffspace credit, and record money transferred out of a wallet. Owner,
// 2026-10-25: no Stripe / PayPal call that moves money ("Bina API": the team
// moves real money by hand), and only live's own phrases reach the guest's
// history (memory admin-finance-payouts-sniffbank-decisions). The admin's note
// goes to the activity log only.
//
// The one thing asked of Stripe / PayPal is a read: the gateway fee taken when
// money goes back is what the provider really charged on the booking's payment
// (gateway.service: read requests only, plus PayPal's sign-in token) - the share
// of it that goes with the amount returned; or a fee the admin enters from the
// provider's statement; or none (owner, 2026-10-25: "api se leke aao").
//
// Every write follows the app's wallet rule (sniff-node dogTransaction.service):
// under the guest's own lock (`wallet:<id>`, the app's name), each row's balance
// is the previous one +/- the amount and never below $0. The admin must quote the
// newest row they saw, so a double click or a second admin cannot post twice.
const { sequelize } = require("../../bootstrap/database");
const { positiveInt } = require("../../config/env");
const lockHelper = require("../../helpers/lock.helper");
const log = require("../../helpers/log.helper");
const { utcNow, dayStartUtc, siteDayOf } = require("../../helpers/clock.helper");
const { spaceTime } = require("../../helpers/space-time.helper");
const { bookingContexts } = require("./finance.booking-context");
const { identity } = require("../../services/identity.service");
const gateway = require("../../services/gateway.service");
const { addDays } = require("../dashboard/dashboard.helper");
const { ledgerKey } = require("../bookings/bookings.helper");
const { ok, fail, hint, cents, dollars, insertIdOf, Refused, isoOf, dayOf, CREDIT_SNIFFSPACE, creditForBooking } = require("./finance.helper");
const { numberMatches, cleanSearch, wordsWithPeople, wordGroups } = require("../../helpers/search.helper");

/* Live's own words (read from live's wallet history 2026-10-25). */
const TRANSFERS = Object.freeze({
  bank: { label: "Bank transfer", description: "Sniffspace transferred the balance to your bank account" },
  paypal: { label: "PayPal", description: "Sniffspace transferred the balance to your paypal account" },
  card: { label: "Refund to the card", description: "Refund to credit card" },
});
/* Live's own phrase family ("payment gateway fee", "3% Payment Gateway Fee"); the fee is now the real one, not 3%. */
const FEE_DESCRIPTION = "Payment Gateway Fee";
const PROVIDER_NAMES = Object.freeze({ stripe: "Stripe", paypal: "PayPal" });
const BUSY = "Someone else is changing this guest's wallet right now. Please try again in a moment.";

/* ---------------- people ---------------- */

/* CHANGE-2820 - real surname / email / mobile only after the access code; otherwise
   the main table's masked copies that each row already carries (masked_*). */
const namesOf = async (rows, key = "userid", revealed = false) => {
  const ids = [...new Set(rows.map((r) => Number(r[key])).filter(Boolean))];
  const found = revealed ? await identity.lookup(ids) : null;
  const real = (id) => (revealed && found && found.ok ? found.byId.get(Number(id)) : null);
  const person = (r) => {
    const id = Number(r[key]);
    if (!id) return null;
    const who = real(id);
    return {
      id,
      name: [String(r.firstname || "").trim(), revealed ? who && who.lastname : r.masked_lastname].filter(Boolean).join(" ") || `Customer ${id}`,
      email: revealed ? (who ? who.email || null : null) : r.masked_email || null,
      mobile: revealed ? (who ? who.mobile || null : null) : r.masked_mobile || null,
      identity: !revealed ? "masked" : !found || !found.ok ? "unavailable" : who ? "ok" : "missing",
    };
  };
  return { person, notice: revealed && found && !found.ok ? "Real names and contact details could not be loaded from the sign-in service right now." : null };
};

/* ---------------- the guests and their balances ---------------- */

const GUEST_SORTS = Object.freeze({ balance_cents: "t.balance", last_at: "t.id", movements: "x.n", id: "x.userid" });
const BALANCES = Object.freeze({ positive: "t.balance > 0", zero: "t.balance = 0", negative: "t.balance < 0" });
/* Each guest's newest row carries their balance (the (userid, id) index answers MAX(id) per guest). */
const NEWEST = `(SELECT userid, MAX(id) AS id, COUNT(*) AS n FROM dtm_dog_transaction GROUP BY userid) x JOIN dtm_dog_transaction t ON t.id = x.id LEFT JOIN dtm_user u ON u.id = x.userid`;

/** The guests' search: every word must be found; a number word is the guest's id, other words a first name or a
 *  real surname, email or mobile (owner, 18 Dec 2026). */
const searchWhere = async (search, column) => {
  const { words, unavailable } = await wordsWithPeople(cleanSearch(search), (text) => identity.search(text, { names: true }));
  const found = wordGroups(words, (w) => [
    ...(w.num ? numberMatches([column], w.num, w.like) : [`u.firstname LIKE ${w.like} COLLATE utf8mb4_unicode_ci`]),
    ...(w.people ? [`${column} IN (${w.people})`] : []),
  ]);
  return { sql: found.sql ? ` AND ${found.sql}` : "", replacements: found.replacements, notice: unavailable ? "Search by email, mobile or surname is not available right now." : null };
};

const guests = async (q, paging, revealed = false) => {
  const s = await searchWhere(q.search, "x.userid");
  const balance = q.balance && BALANCES[q.balance] ? ` AND ${BALANCES[q.balance]}` : "";
  const dir = paging.order === "asc" ? "ASC" : "DESC";
  const column = GUEST_SORTS[paging.sort] || "t.balance";
  const [[[summary]], [rows]] = await Promise.all([
    sequelize.query(
      `SELECT ${hint()} COUNT(*) AS n, SUM(t.balance > 0) AS positive, COALESCE(SUM(CASE WHEN t.balance > 0 THEN t.balance END), 0) AS owed, SUM(t.balance < 0) AS negative, SUM(t.balance = 0) AS zero,
              SUM(CASE WHEN 1 = 1${balance} THEN 1 ELSE 0 END) AS matching
         FROM ${NEWEST} WHERE 1 = 1${s.sql}`,
      { replacements: s.replacements },
    ),
    sequelize.query(`SELECT ${hint()} x.userid, x.n, t.id AS last_id, t.balance, t.created_date, t.booking_id, u.firstname, u.lastname AS masked_lastname, u.email AS masked_email, u.mobile AS masked_mobile FROM ${NEWEST} WHERE 1 = 1${s.sql}${balance} ORDER BY ${column} ${dir}, x.userid ${dir} LIMIT :limit OFFSET :offset`, {
      replacements: { ...s.replacements, limit: paging.limit, offset: paging.offset },
    }),
  ]);
  const [names, bookings] = await Promise.all([namesOf(rows, "userid", revealed), bookingContexts(rows, "guest")]);
  return {
    identity_revealed: revealed,
    rows: rows.map((r) => ({ id: Number(r.userid), guest: names.person(r), balance_cents: cents(r.balance), movements: Number(r.n), last_at: isoOf(r.created_date), last_space_time: spaceTime(r.created_date, bookings.get(r)) })),
    total: Number(summary.matching || 0),
    summary: { guests: Number(summary.n || 0), positive: Number(summary.positive || 0), owed_cents: cents(summary.owed), negative: Number(summary.negative || 0), zero: Number(summary.zero || 0) },
    notice: s.notice || names.notice,
  };
};

/* ---------------- every movement ---------------- */

const MOVEMENT_SORTS = Object.freeze({ id: "t.id", amount_cents: "t.amount" });

const movementWhere = async (q) => {
  const where = ["1 = 1"];
  const replacements = {};
  if (q.guest_id) {
    where.push("t.userid = :guestId");
    replacements.guestId = q.guest_id;
  }
  if (q.type) where.push(q.type === "debit" ? "t.type = 'd'" : "t.type = 'c'");
  if (q.created_from) {
    where.push("t.created_date >= :createdFrom");
    replacements.createdFrom = dayStartUtc(q.created_from);
  }
  if (q.created_to) {
    where.push("t.created_date < :createdTo");
    replacements.createdTo = dayStartUtc(addDays(q.created_to, 1));
  }
  let notice = null;
  /* Every word must be found (owner, 18 Dec 2026); digits also match part of a booking, guest or row ID. */
  const { words, unavailable } = await wordsWithPeople(cleanSearch(q.search), (text) => identity.search(text, { names: true }));
  const found = wordGroups(words, (w) => [
    `t.description LIKE ${w.like} COLLATE utf8mb4_unicode_ci`,
    ...(w.num
      ? numberMatches(["t.booking_id", "t.userid", "t.id"], w.num, w.like)
      : [`t.userid IN (SELECT u2.id FROM dtm_user u2 WHERE u2.firstname LIKE ${w.like} COLLATE utf8mb4_unicode_ci)`]),
    ...(w.people ? [`t.userid IN (${w.people})`] : []),
  ]);
  if (found.sql) {
    where.push(found.sql);
    Object.assign(replacements, found.replacements);
  }
  if (unavailable) notice = "Search by email, mobile or surname is not available right now.";
  return { sql: where.join(" AND "), replacements, notice };
};

const shapeMovement = (r, person, booking) => ({
  id: Number(r.id),
  guest: person ? person(r) : null,
  type: r.type === "d" ? "debit" : "credit",
  description: String(r.description || ""),
  amount_cents: cents(r.amount),
  balance_cents: cents(r.balance),
  booking: Number(r.booking_id) ? { key: Number(r.booking_id), id: Number(booking?.id) || null } : null,
  /* A TIMESTAMP holding the visit day as a real instant (the old site saved Sydney midnight): its Sydney day (BUG-3326). */
  booking_date: siteDayOf(r.booking_date),
  created_at: isoOf(r.created_date),
  created_space_time: spaceTime(r.created_date, booking),
  receipt: String(r.is_receipt) === "1" ? String(r.receipt_id || "") : null,
});
const MOVEMENT_COLUMNS = `t.id, t.userid, t.type, t.description, t.amount, t.balance, t.booking_id, t.booking_date, t.created_date, t.is_receipt, t.receipt_id`;

const movements = async (q, paging, revealed = false) => {
  const w = await movementWhere(q);
  const dir = paging.order === "asc" ? "ASC" : "DESC";
  const column = MOVEMENT_SORTS[paging.sort] || "t.id";
  const [[[count]], [rows]] = await Promise.all([
    sequelize.query(`SELECT ${hint()} COUNT(*) AS n FROM dtm_dog_transaction t WHERE ${w.sql}`, { replacements: w.replacements }),
    sequelize.query(`SELECT ${hint()} ${MOVEMENT_COLUMNS}, u.firstname, u.lastname AS masked_lastname, u.email AS masked_email, u.mobile AS masked_mobile FROM dtm_dog_transaction t LEFT JOIN dtm_user u ON u.id = t.userid WHERE ${w.sql} ORDER BY ${column} ${dir}, t.id ${dir} LIMIT :limit OFFSET :offset`, {
      replacements: { ...w.replacements, limit: paging.limit, offset: paging.offset },
    }),
  ]);
  const [names, bookings] = await Promise.all([namesOf(rows, "userid", revealed), bookingContexts(rows, "guest")]);
  return { rows: rows.map((r) => shapeMovement(r, names.person, bookings.get(r))), total: Number(count.n || 0), identity_revealed: revealed, notice: w.notice || names.notice };
};

/* ---------------- one guest ---------------- */

const guest = async (userId, paging, revealed = false) => {
  const [[u]] = await sequelize.query(`SELECT ${hint()} u.id, u.firstname, u.lastname AS masked_lastname, u.email AS masked_email, u.mobile AS masked_mobile, u.usertimezone FROM dtm_user u WHERE u.id = :userId`, { replacements: { userId } });
  if (!u) return fail(404, "not_found", "That customer does not exist.");
  const [[[last]], [[count]], [rows], [bookings]] = await Promise.all([
    sequelize.query(`SELECT ${hint()} t.id, t.balance FROM dtm_dog_transaction t WHERE t.userid = :userId ORDER BY t.id DESC LIMIT 1`, { replacements: { userId } }),
    sequelize.query(`SELECT ${hint()} COUNT(*) AS n FROM dtm_dog_transaction t WHERE t.userid = :userId`, { replacements: { userId } }),
    sequelize.query(`SELECT ${hint()} ${MOVEMENT_COLUMNS} FROM dtm_dog_transaction t WHERE t.userid = :userId ORDER BY t.id DESC LIMIT :limit OFFSET :offset`, { replacements: { userId, limit: paging.limit, offset: paging.offset } }),
    /* The guest's cancelled bookings: the ones a "booking cancellation" credit can name. */
    sequelize.query(`SELECT ${hint()} b.id, b.booking_id, b.booking_date, b.space_name FROM dtm_booking b WHERE b.user_id = :userId AND b.booking_status = '3' AND (b.is_deleted = 0 OR b.is_deleted IS NULL) ORDER BY b.id DESC LIMIT 100`, {
      replacements: { userId },
    }),
  ]);
  const row = { userid: u.id, firstname: u.firstname, masked_lastname: u.masked_lastname, masked_email: u.masked_email, masked_mobile: u.masked_mobile };
  const [names, contexts] = await Promise.all([namesOf([row], "userid", revealed), bookingContexts(rows, "guest")]);
  return ok("Wallet", "sniffbank_guest", {
    identity_revealed: revealed,
    guest: names.person(row),
    balance_cents: last ? cents(last.balance) : 0,
    last_row_id: last ? Number(last.id) : 0,
    movements: Number(count.n || 0),
    rows: rows.map((r) => shapeMovement(r, null, contexts.get(r))),
    total: Number(count.n || 0),
    page: paging.page,
    per_page: paging.perPage,
    cancelled_bookings: bookings.map((b) => ({ id: Number(b.id), code: String(b.booking_id || b.id), date: dayOf(b.booking_date), space_name: b.space_name || "" })),
    notice: names.notice,
  });
};

/* ---------------- the two hand-made entries ---------------- */

/** The guest's newest row, locked, checked against the one the admin saw. */
const lockNewest = async (userId, lastRowId, transaction) => {
  const [[last]] = await sequelize.query("SELECT t.id, t.balance FROM dtm_dog_transaction t WHERE t.userid = :userId ORDER BY t.id DESC LIMIT 1 FOR UPDATE", { replacements: { userId }, transaction });
  const newest = last ? Number(last.id) : 0;
  if (newest !== Number(lastRowId)) throw new Refused(fail(409, "changed", "This wallet has changed since you opened it (a payment or another entry was added). Please look at it again before saving."));
  return last ? cents(last.balance) : 0;
};

const insertRow = async (row, transaction) =>
  insertIdOf(
    await sequelize.query(
      `INSERT INTO dtm_dog_transaction (userid, booking_id, type, description, amount, balance, booking_date, created_date, user_time_zone)
       VALUES (:userId, :bookingKey, :type, :description, :amount, :balance, :bookingDate, :createdDate, :zone)`,
      { replacements: { ...row, createdDate: utcNow() }, transaction },
    ),
  );

/** The booking an entry names: must be this guest's, and cancelled for a cancellation credit. */
const bookingOf = async (userId, bookingId, transaction, { cancelled }) => {
  const [[b]] = await sequelize.query("SELECT b.id, b.booking_id, b.user_id, b.booking_status, b.booking_date, b.booking_time_zone, b.is_deleted FROM dtm_booking b WHERE b.id = :bookingId", {
    replacements: { bookingId },
    transaction,
  });
  if (!b || Number(b.user_id) !== Number(userId) || Number(b.is_deleted)) throw new Refused(fail(404, "booking_not_found", "That booking is not one of this guest's bookings."));
  if (cancelled && String(b.booking_status) !== "3") throw new Refused(fail(400, "booking_not_cancelled", `Booking #${b.booking_id || b.id} is not cancelled, so a booking cancellation credit cannot name it.`));
  return b;
};

/** Adds a Sniffspace credit to a guest's wallet (money they can spend on a booking). */
const credit = async (userId, body, actor) => {
  const adminName = log.displayName(actor.user) || `Admin ${actor.id}`;
  const result = await lockHelper.withNamedLocks([`wallet:${Number(userId)}`], BUSY, async () => {
    try {
      return await sequelize.transaction(async (transaction) => {
        const [[u]] = await sequelize.query("SELECT u.id, u.usertimezone FROM dtm_user u WHERE u.id = :userId", { replacements: { userId }, transaction });
        if (!u) throw new Refused(fail(404, "not_found", "That customer does not exist."));
        const b = body.kind === "booking" ? await bookingOf(userId, body.booking_id, transaction, { cancelled: true }) : null;
        const before = await lockNewest(userId, body.last_row_id, transaction);
        const after = Math.max(before + body.amount_cents, 0);
        const description = b ? creditForBooking(String(b.booking_id || b.id)) : CREDIT_SNIFFSPACE;
        const rowId = await insertRow(
          {
            userId,
            bookingKey: b ? ledgerKey(b) : 0,
            type: "c",
            description,
            amount: dollars(body.amount_cents),
            balance: dollars(after),
            bookingDate: b && b.booking_date ? b.booking_date : utcNow(),
            zone: (b && String(b.booking_time_zone || "").trim()) || String(u.usertimezone || "").trim() || null,
          },
          transaction,
        );
        return ok(`$${dollars(body.amount_cents)} credit added to the wallet.`, "sniffbank_credit", { row_id: rowId, description, amount_cents: body.amount_cents, balance_cents: after, booking_id: b ? Number(b.id) : null });
      });
    } catch (error) {
      if (error instanceof Refused) return error.answer;
      throw error;
    }
  });
  if (result.status === "1") {
    await log.writeActivity({
      user: actor.user,
      logType: "SniffBank Credit Added",
      description: `${adminName} added $${dollars(body.amount_cents)} to customer ${userId}'s SniffBank ("${result.data.description}"). Note: ${body.note}`,
      newData: { customer: Number(userId), amount: dollars(body.amount_cents), description: result.data.description, row: result.data.row_id, balance: dollars(result.data.balance_cents), booking: result.data.booking_id, note: body.note },
    });
  }
  return result;
};

/** What the provider charged on a booking's payment, and the share that goes with `amountCents`. */
const feePreview = async (userId, bookingId, amountCents) => {
  const [[b]] = await sequelize.query(`SELECT ${hint()} b.id, b.user_id, b.booking_id, b.is_deleted FROM dtm_booking b WHERE b.id = :bookingId`, { replacements: { bookingId } });
  if (!b || Number(b.user_id) !== Number(userId) || Number(b.is_deleted)) return fail(404, "booking_not_found", "That booking is not one of this guest's bookings.");
  const found = await identity.lookup([userId], { exact: true });
  const email = found.ok && found.byId.get(Number(userId)) ? found.byId.get(Number(userId)).email : null;
  const fee = await gateway.feeForBooking(Number(bookingId), { email });
  if (!fee.ok) return ok("No fee found", "gateway_fee", { found: false, provider: fee.provider, reason: fee.reason, booking: String(b.booking_id || b.id) });
  return ok("Gateway fee", "gateway_fee", {
    found: true,
    provider: fee.provider,
    provider_name: PROVIDER_NAMES[fee.provider],
    fee_cents: fee.fee_cents,
    gross_cents: fee.gross_cents,
    share_cents: amountCents ? gateway.shareOf(fee, amountCents) : fee.fee_cents,
    source: fee.source,
    reference: fee.reference,
    booking: String(b.booking_id || b.id),
  });
};

/** Records money the team has transferred out of a guest's wallet (and the gateway fee, when taken). */
const transfer = async (userId, body, actor) => {
  const adminName = log.displayName(actor.user) || `Admin ${actor.id}`;
  const method = TRANSFERS[body.method];
  /* The provider's fee is read before any lock is taken: a slow provider never holds the wallet. */
  let provider = null;
  if (body.fee_mode === "provider") {
    const preview = await feePreview(userId, body.booking_id, body.amount_cents);
    if (preview.status !== "1") return preview;
    if (!preview.data.found) return fail(409, "fee_unavailable", `${preview.data.reason} Enter the fee from the provider's statement instead, or choose no fee.`);
    provider = preview.data;
  }
  const result = await lockHelper.withNamedLocks([`wallet:${Number(userId)}`], BUSY, async () => {
    try {
      return await sequelize.transaction(async (transaction) => {
        const [[u]] = await sequelize.query("SELECT u.id, u.usertimezone FROM dtm_user u WHERE u.id = :userId", { replacements: { userId }, transaction });
        if (!u) throw new Refused(fail(404, "not_found", "That customer does not exist."));
        const b = body.booking_id ? await bookingOf(userId, body.booking_id, transaction, { cancelled: false }) : null;
        const before = await lockNewest(userId, body.last_row_id, transaction);
        if (body.amount_cents > before) throw new Refused(fail(400, "more_than_balance", `The amount cannot be more than the wallet balance, $${dollars(Math.max(before, 0))}.`));
        const fee = provider ? gateway.shareOf({ ok: true, fee_cents: provider.fee_cents, gross_cents: provider.gross_cents }, body.amount_cents) : body.fee_mode === "manual" ? body.fee_cents : 0;
        if (fee >= body.amount_cents) throw new Refused(fail(400, "fee_too_large", `The fee ($${dollars(fee)}) must be less than the amount leaving the wallet.`));
        const sent = body.amount_cents - fee;
        const shared = {
          userId,
          bookingKey: b ? ledgerKey(b) : 0,
          type: "d",
          bookingDate: b && b.booking_date ? b.booking_date : utcNow(),
          zone: (b && String(b.booking_time_zone || "").trim()) || String(u.usertimezone || "").trim() || null,
        };
        let balance = before;
        const rows = [];
        /* Live's order: the fee first, then the transfer of what is left (2026-03-16: $4.92 fee, then $159.08 to the bank). */
        if (fee) {
          balance = Math.max(balance - fee, 0);
          rows.push(await insertRow({ ...shared, description: FEE_DESCRIPTION, amount: dollars(fee), balance: dollars(balance) }, transaction));
        }
        balance = Math.max(balance - sent, 0);
        rows.push(await insertRow({ ...shared, description: method.description, amount: dollars(sent), balance: dollars(balance) }, transaction));
        return ok(
          fee ? `$${dollars(sent)} transfer and the $${dollars(fee)} fee recorded.` : `$${dollars(sent)} transfer recorded.`,
          "sniffbank_transfer",
          { rows, amount_cents: body.amount_cents, fee_cents: fee, sent_cents: sent, balance_cents: balance, method: body.method, fee_source: provider ? provider.source : body.fee_mode, fee_reference: provider ? provider.reference : "" },
        );
      });
    } catch (error) {
      if (error instanceof Refused) return error.answer;
      throw error;
    }
  });
  if (result.status === "1") {
    await log.writeActivity({
      user: actor.user,
      logType: "SniffBank Transfer Recorded",
      description: `${adminName} recorded $${dollars(result.data.sent_cents)} sent by ${method.label.toLowerCase()} (reference ${body.reference}) out of customer ${userId}'s SniffBank${result.data.fee_cents ? `, with a $${dollars(result.data.fee_cents)} gateway fee (${provider ? `${provider.provider_name}'s own figure, ${provider.reference}` : "entered by hand"})` : ""}.${body.note ? ` Note: ${body.note}` : ""}`,
      newData: { customer: Number(userId), method: body.method, reference: body.reference, sent: dollars(result.data.sent_cents), fee: dollars(result.data.fee_cents), fee_source: result.data.fee_source, fee_reference: result.data.fee_reference, booking: body.booking_id || null, rows: result.data.rows, balance: dollars(result.data.balance_cents), note: body.note || "" },
    });
  }
  return result;
};

/* ---------------- CSV of the balances ---------------- */

const csvCell = (value) => {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
};
const csvLine = (cells) => `${cells.map(csvCell).join(",")}\r\n`;

const exportGuests = async (q, actor, revealed = false) => {
  const max = positiveInt(process.env.ADMIN_EXPORT_MAX_ROWS, 100000);
  const first = await guests(q, { offset: 0, limit: 1, page: 1, perPage: 1, sort: "balance_cents", order: "desc" }, revealed);
  if (first.notice && q.search) return fail(503, "search_unavailable", first.notice);
  if (!first.total) return fail(404, "empty", "No wallets match, so there is nothing to export.");
  if (first.total > max) return fail(400, "too_many_rows", `${first.total.toLocaleString("en-AU")} wallets match. An export can hold up to ${max.toLocaleString("en-AU")} - narrow the filters.`);
  const all = await guests(q, { offset: 0, limit: first.total, page: 1, perPage: first.total, sort: "balance_cents", order: "desc" }, revealed);
  let out = `﻿${csvLine(["Customer ID", "Name", "Email", "Mobile", "Balance ($)", "Movements", "Last movement (UTC)", "Last movement (space time)"])}`;
  for (const r of all.rows) out += csvLine([r.id, r.guest && r.guest.name, r.guest && r.guest.email, r.guest && r.guest.mobile, dollars(r.balance_cents), r.movements, r.last_at ? r.last_at.slice(0, 19).replace("T", " ") : "", r.last_space_time]);
  await log.writeActivity({ user: actor.user, logType: "SniffBank exported", description: `SniffBank balances exported to CSV: ${all.rows.length} wallets`, newData: { rows: all.rows.length, balance: q.balance || "any" } });
  return ok("Export", "sniffbank_export", { csv: out, file: `sniffspace-sniffbank-${new Date().toISOString().slice(0, 10)}.csv` });
};

module.exports = { guests, movements, guest, credit, transfer, feePreview, exportGuests, searchWhere, movementWhere, TRANSFERS, FEE_DESCRIPTION, CREDIT_SNIFFSPACE, creditForBooking, GUEST_SORTS, MOVEMENT_SORTS, BALANCES };
