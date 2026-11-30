// Shared by the Finance screens (host payouts, host transactions, SniffBank):
// answer shapes, money in whole cents, readers for raw query results, the month
// window and the "nothing changed since you looked" fingerprint.
const crypto = require("crypto");
const { positiveInt } = require("../../config/env");
const { siteNow } = require("../../helpers/clock.helper");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });
const hint = () => `/*+ MAX_EXECUTION_TIME(${positiveInt(process.env.LIST_QUERY_TIMEOUT_MS, 8000)}) */`;

/** A stored DECIMAL as whole cents; money is added up in cents, never in floats. */
const cents = (v) => {
  if (v === null || v === undefined || v === "") return 0;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};
const dollars = (c) => (c / 100).toFixed(2);

/* A raw INSERT / UPDATE answers [insertId, affectedRows] or [header, header] depending on the statement. */
const insertIdOf = ([a, b]) => (typeof a === "number" ? a : a && a.insertId !== undefined ? Number(a.insertId) : b && b.insertId !== undefined ? Number(b.insertId) : 0);
const affectedOf = ([a, b]) => {
  for (const x of [b, a]) {
    if (typeof x === "number") return x;
    if (x && x.affectedRows !== undefined) return Number(x.affectedRows);
  }
  return 0;
};

/** A refusal thrown inside a transaction so it rolls back, carrying the answer to give. */
class Refused extends Error {
  constructor(answer) {
    super(answer.message);
    this.answer = answer;
  }
}

const MONTHS = Object.freeze(["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]);
const pad = (n) => String(n).padStart(2, "0");

/**
 * A calendar month as stored-clock text, [start, next): the same frame MONTH()/YEAR()
 * use on these columns in this connection.
 */
const monthWindow = (month, year) => ({
  month,
  year,
  start: `${year}-${pad(month)}-01 00:00:00`,
  next: month === 12 ? `${year + 1}-01-01 00:00:00` : `${year}-${pad(month + 1)}-01 00:00:00`,
  label: `${MONTHS[month - 1]} ${year}`,
});
/** The Sydney month it is now, and the one before (the month a payout normally settles). */
const thisMonth = () => {
  const [y, m] = siteNow().slice(0, 7).split("-").map(Number);
  return { month: m, year: y };
};
const previousMonth = () => {
  const { month, year } = thisMonth();
  return month === 1 ? { month: 12, year: year - 1 } : { month: month - 1, year };
};
/** True when the month has not started yet on the Sydney calendar. */
const isFuture = (month, year) => {
  const now = thisMonth();
  return year > now.year || (year === now.year && month > now.month);
};

/** "Nothing changed since you looked": a short hash of what the admin saw. */
const fingerprint = (...parts) => crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);

/** A stored timestamp as an ISO instant (the ledgers store UTC), or null. */
const isoOf = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const d = v instanceof Date ? v : new Date(`${String(v).slice(0, 19).replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) || d.getUTCFullYear() < 1000 ? null : d.toISOString();
};
/** A stored timestamp's day ("YYYY-MM-DD" of the stored text), or null. */
const dayOf = (v) => {
  const iso = isoOf(v);
  return iso ? iso.slice(0, 10) : null;
};

const escapeLike = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

module.exports = { ok, fail, hint, cents, dollars, insertIdOf, affectedOf, Refused, MONTHS, monthWindow, thisMonth, previousMonth, isFuture, fingerprint, isoOf, dayOf, escapeLike };
