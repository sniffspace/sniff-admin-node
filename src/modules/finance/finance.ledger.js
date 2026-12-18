// Finance -> Transactions: every row of the hosts' earnings ledger (dtm_transaction),
// with the old admin's two lists in one ("Host transaction" and "Liability
// transaction" = kind "liability"). Read only; CSV export of what the filters match.
const { sequelize } = require("../../bootstrap/database");
const { positiveInt } = require("../../config/env");
const log = require("../../helpers/log.helper");
const { dayStartUtc, siteDayOf } = require("../../helpers/clock.helper");
const { spaceTime } = require("../../helpers/space-time.helper");
const { bookingContexts } = require("./finance.booking-context");
const { identity } = require("../../services/identity.service");
const { addDays } = require("../dashboard/dashboard.helper");
const { ok, fail, hint, cents, dollars, isoOf, siteWallIso } = require("./finance.helper");
const { numberMatches, cleanSearch, wordsWithPeople, wordGroups } = require("../../helpers/search.helper");

const SORTS = Object.freeze({ id: "t.id", created_at: "t.created_date", booking_date: "t.booking_date", amount_cents: "t.amount" });
const KINDS = Object.freeze({ booking: "t.booking_id <> '0'", payout: "t.booking_id = '0'", liability: "t.liablities_amount <> 0" });

/** The WHERE for the list, the count and the export. */
const whereOf = async (q) => {
  const where = ["1 = 1"];
  const replacements = {};
  let notice = null;
  if (q.host_id) {
    where.push("t.userid = :hostId");
    replacements.hostId = q.host_id;
  }
  if (q.type) where.push(q.type === "debit" ? "t.type = 'd'" : "t.type = 'c'");
  if (q.paid) where.push(q.paid === "yes" ? "t.is_paid = '1'" : "t.is_paid = '0'");
  if (q.kind && KINDS[q.kind]) where.push(KINDS[q.kind]);
  /* created_date is stored in UTC: a Sydney day range becomes its UTC instants. */
  if (q.created_from) {
    where.push("t.created_date >= :createdFrom");
    replacements.createdFrom = dayStartUtc(q.created_from);
  }
  if (q.created_to) {
    where.push("t.created_date < :createdTo");
    replacements.createdTo = dayStartUtc(addDays(q.created_to, 1));
  }
  /* booking_date is a TIMESTAMP holding the visit day as a real instant (the old site saved Sydney midnight, the app
     00:00 UTC of the day), so a visit day is asked for as the UTC instants its Sydney day starts and ends at (BUG-3326). */
  if (q.booking_from) {
    where.push("t.booking_date >= :bookingFrom");
    replacements.bookingFrom = dayStartUtc(q.booking_from);
  }
  if (q.booking_to) {
    where.push("t.booking_date < :bookingTo");
    replacements.bookingTo = dayStartUtc(addDays(q.booking_to, 1));
  }
  /* Owner, 18 Dec 2026: every word must be found (AND), each in any field (OR); a booking code is matched anywhere
     ("96B" finds 50096B), digits also match part of a host or row ID. */
  const { words, unavailable } = await wordsWithPeople(cleanSearch(q.search), (text) => identity.search(text, { names: true }));
  const found = wordGroups(words, (w) => [
    "t.booking_id LIKE " + w.like,
    `t.description LIKE ${w.like} COLLATE utf8mb4_unicode_ci`,
    ...(w.num ? numberMatches(["t.userid", "t.id"], w.num, w.like) : [`t.userid IN (SELECT u.id FROM dtm_user u WHERE u.firstname LIKE ${w.like} COLLATE utf8mb4_unicode_ci)`]),
    ...(w.people ? [`t.userid IN (${w.people})`] : []),
  ]);
  if (found.sql) {
    where.push(found.sql);
    Object.assign(replacements, found.replacements);
  }
  if (unavailable) notice = "Search by email, mobile or surname is not available right now.";
  return { sql: where.join(" AND "), replacements, notice };
};

const shapeRows = async (rows, revealed = false) => {
  const hostIds = [...new Set(rows.map((r) => Number(r.userid)).filter(Boolean))];
  /* CHANGE-2820 - real surname only after the access code; the main table's masked copy otherwise. */
  const [found, bookings] = await Promise.all([revealed ? identity.lookup(hostIds) : null, bookingContexts(rows, "host")]);
  const real = (id) => (revealed && found && found.ok ? found.byId.get(Number(id)) : null);
  return {
    rows: rows.map((r) => ({
      id: Number(r.id),
      created_at: isoOf(r.created_date),
      created_space_time: spaceTime(r.created_date, bookings.get(r)),
      paid_space_time: spaceTime(r.paid_date, bookings.get(r)),
      booking_date: siteDayOf(r.booking_date),
      host: r.userid ? { id: Number(r.userid), identity: !revealed ? "masked" : !found || !found.ok ? "unavailable" : real(r.userid) ? "ok" : "missing", name: [String(r.firstname || "").trim(), revealed ? real(r.userid) && real(r.userid).lastname : r.masked_lastname].filter(Boolean).join(" ") || `Host ${r.userid}`, email: real(r.userid) ? real(r.userid).email || null : null } : null,
      description: String(r.description || ""),
      type: r.type === "d" ? "debit" : "credit",
      amount_cents: cents(r.amount),
      liability_cents: cents(r.liablities_amount),
      balance_cents: cents(r.balance),
      reversed: Boolean(Number(r.reversed)),
      paid: String(r.is_paid) === "1",
      /* paid_date holds the real moment (the old admin's Sydney session, this one's utcNow), shown on the Sydney clock. */
      paid_at: siteWallIso(r.paid_date),
      booking: String(r.booking_id || "0") === "0" ? null : { code: String(r.booking_id), id: Number(bookings.get(r)?.id) || null },
      kind: String(r.booking_id || "0") === "0" ? "payout" : "booking",
    })),
    notice: revealed && found && !found.ok ? "Real names could not be loaded from the sign-in service right now." : null,
  };
};

const COLUMNS = `t.id, t.userid, t.booking_id, t.type, t.description, t.amount, t.liablities_amount, t.balance, t.is_paid, t.paid_date, t.booking_date, t.created_date,
  u.firstname, u.lastname AS masked_lastname`;

const list = async (q, paging, revealed = false) => {
  const w = await whereOf(q);
  const dir = paging.order === "asc" ? "ASC" : "DESC";
  const column = SORTS[paging.sort] || "t.id";
  const [[[count]], [rows]] = await Promise.all([
    sequelize.query(`SELECT ${hint()} COUNT(*) AS n, COALESCE(SUM(CASE WHEN t.type = 'c' THEN t.amount ELSE 0 END), 0) AS credits, COALESCE(SUM(CASE WHEN t.type = 'd' THEN t.amount ELSE 0 END), 0) AS debits FROM dtm_transaction t WHERE ${w.sql}`, { replacements: w.replacements }),
    sequelize.query(`SELECT ${hint()} ${COLUMNS}, EXISTS (SELECT 1 FROM dtm_transaction rev WHERE rev.userid = t.userid AND rev.booking_id = t.booking_id AND rev.description LIKE CONCAT('Reversal of transaction #',t.id,'.%')) AS reversed FROM dtm_transaction t LEFT JOIN dtm_user u ON u.id = t.userid WHERE ${w.sql} ORDER BY ${column} ${dir}, t.id ${dir} LIMIT :limit OFFSET :offset`, {
      replacements: { ...w.replacements, limit: paging.limit, offset: paging.offset },
    }),
  ]);
  const shaped = await shapeRows(rows, revealed);
  return { rows: shaped.rows, total: Number(count.n || 0), summary: { credits_cents: cents(count.credits), debits_cents: cents(count.debits) }, identity_revealed: revealed, notice: w.notice || shaped.notice };
};

/* ---------------- CSV ---------------- */

const csvCell = (value) => {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
};
const csvLine = (cells) => `${cells.map(csvCell).join(",")}\r\n`;
const sydney = (iso) => (iso ? new Date(iso).toLocaleString("en-AU", { timeZone: "Australia/Sydney", hour12: false }) : "");

const CSV_COLUMNS = [
  ["ID", (r) => r.id],
  ["Date (Sydney time)", (r) => sydney(r.created_at)],
  ["Host ID", (r) => r.host && r.host.id],
  ["Host", (r) => r.host && r.host.name],
  ["Host email", (r) => r.host && r.host.email],
  ["Description", (r) => r.description],
  ["Booking", (r) => (r.booking ? r.booking.code : "")],
  ["Visit date", (r) => r.booking_date],
  ["Credit ($)", (r) => (r.type === "credit" ? dollars(r.amount_cents) : "")],
  ["Debit ($)", (r) => (r.type === "debit" ? dollars(r.amount_cents) : "")],
  ["Liability ($)", (r) => (r.liability_cents ? dollars(r.liability_cents) : "")],
  ["Balance ($)", (r) => dollars(r.balance_cents)],
  ["Paid", (r) => (r.paid ? "Yes" : "No")],
  ["Paid on (Sydney time)", (r) => (r.paid_at ? r.paid_at.slice(0, 19).replace("T", " ") : "")],
  ["Written (space time)", (r) => r.created_space_time],
  ["Paid on (space time)", (r) => r.paid_space_time],
];

const prepareExport = async (q, revealed = false) => {
  const w = await whereOf(q);
  if (w.notice) return fail(503, "search_unavailable", w.notice);
  const [[count]] = await sequelize.query(`SELECT ${hint()} COUNT(*) AS n FROM dtm_transaction t WHERE ${w.sql}`, { replacements: w.replacements });
  const total = Number(count.n || 0);
  const max = positiveInt(process.env.ADMIN_EXPORT_MAX_ROWS, 100000);
  if (!total) return fail(404, "empty", "No transactions match these filters, so there is nothing to export.");
  if (total > max) return fail(400, "too_many_rows", `${total.toLocaleString("en-AU")} transactions match. An export can hold up to ${max.toLocaleString("en-AU")} - narrow the filters and export in parts.`);
  return ok("Ready", "export_ready", { where: w, total, revealed });
};

const writeExport = async (res, prepared, actor, isClosed) => {
  const { where, total, revealed = false } = prepared.data;
  const chunk = positiveInt(process.env.ADMIN_EXPORT_CHUNK, 1000);
  res.write("﻿");
  res.write(csvLine(CSV_COLUMNS.map(([h]) => h)));
  let afterId = null;
  let written = 0;
  while (!isClosed()) {
    const [rows] = await sequelize.query(
      `SELECT ${hint()} ${COLUMNS} FROM dtm_transaction t LEFT JOIN dtm_user u ON u.id = t.userid WHERE ${where.sql}${afterId ? " AND t.id < :afterId" : ""} ORDER BY t.id DESC LIMIT :limit`,
      { replacements: { ...where.replacements, afterId, limit: chunk } },
    );
    if (!rows.length) break;
    const shaped = await shapeRows(rows, revealed);
    for (const r of shaped.rows) res.write(csvLine(CSV_COLUMNS.map(([, get]) => get(r))));
    written += rows.length;
    afterId = Number(rows[rows.length - 1].id);
    if (rows.length < chunk) break;
  }
  res.end();
  await log.writeActivity({ user: actor.user, logType: "Host transactions exported", description: `Host transactions exported to CSV: ${written} of ${total} rows`, newData: { rows: written } });
  return written;
};

module.exports = { list, prepareExport, writeExport, whereOf, SORTS, KINDS };
