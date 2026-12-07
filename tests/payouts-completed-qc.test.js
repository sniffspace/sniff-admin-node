// Owner, 3 Dec 2026: switch on the Finance menu item for completed host payments as well, and make all of it work properly - the old
// admin's "Host Completed Payment" menu is back as "Host completed payments". Its list must say, for every
// paid month, what it still needs (the row colours), and every column sorts on the server, exactly: a value
// that is not there goes last whichever way the column sorts, and the host id settles a tie.
//
// The real list code runs; only the database answers, the invoice folder and the sign-in store are faked.
// NODE_ENV=test (tests/_setup.js) locks writes and sends.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const { sequelize } = require("../src/bootstrap/database");
const payouts = require("../src/modules/finance/finance.payouts");
const invoice = require("../src/modules/finance/invoice/invoice.file");
const { identity } = require("../src/services/identity.service");
const { payoutsList } = require("../src/modules/finance/finance.validator");

/** One host's sums for the month, in the shape the SUMS query answers. */
const sums = (userid, creditCents, debitCents, extra = {}) => ({
  userid,
  c_n: creditCents ? 1 : 0,
  c_sum: (creditCents / 100).toFixed(2),
  c_ids: userid,
  c_max: userid,
  d_n: debitCents ? 1 : 0,
  d_sum: (debitCents / 100).toFixed(2),
  d_ids: debitCents ? userid + 1000 : 0,
  d_max: debitCents ? userid + 1000 : null,
  ...extra,
});
const host = (id, firstname, spaces) => ({ id, firstname, masked_lastname: "O****", masked_email: `h${id}@e****.com`, masked_mobile: null, accountid: String(1000 + id), spaces, bank_id: 3, bank_created: null, bank_updated: null });

let restore = [];
let asked = [];

/**
 * Answers each raw query by what it reads; anything unknown is an empty result.
 *
 * @param {Array<[string, object[]]>} answers - A piece of SQL and the rows a query containing it gets.
 */
const fakeQueries = (answers) => {
  const original = sequelize.query;
  sequelize.query = async (sql) => {
    const text = String(sql);
    asked.push(text);
    for (const [needle, rows] of answers) if (text.includes(needle)) return [rows, []];
    return [[], []];
  };
  restore.push(() => {
    sequelize.query = original;
  });
};

/**
 * Says which hosts' invoice files are in the invoice folder.
 *
 * @param {number[]} made - The hosts whose file is there.
 */
const invoiceFiles = (made) => {
  const original = invoice.fileState;
  invoice.fileState = async (hostId) => ({ exists: made.includes(Number(hostId)), name: `invoice_september_2026_${hostId}.pdf`, made_at: made.includes(Number(hostId)) ? "2026-10-02T00:15:00.000Z" : null });
  restore.push(() => {
    invoice.fileState = original;
  });
};

beforeEach(() => {
  asked = [];
  const saved = { lookup: identity.lookup, search: identity.search };
  identity.lookup = async () => {
    throw new Error("the sign-in store must not be asked for a masked list");
  };
  identity.search = async () => ({ ok: true, ids: [] });
  restore.push(() => Object.assign(identity, saved));
});
afterEach(() => {
  while (restore.length) restore.pop()();
});

const PAGE = { offset: 0, limit: 25, sort: "amount_cents", order: "desc" };

test("every paid month says what it still needs, the most pressing first", async () => {
  fakeQueries([
    /* 504 was paid, then a correction for the same month came in: it is still to settle. */
    ["FROM dtm_transaction t WHERE t.is_paid = '0'", [sums(504, 0, 1500)]],
    ["FROM dtm_transaction t WHERE t.is_paid = '1'", [
      sums(501, 14200, 400, { paid_at: "2026-10-02 10:15:00" }),
      sums(502, 3000, 3000, { paid_at: "2026-10-02 10:16:00" }),
      sums(503, 5000, 0, { paid_at: "2026-10-02 10:17:00" }),
      sums(504, 8000, 0, { paid_at: "2026-10-02 10:18:00" }),
      sums(505, 1000, 2500, { paid_at: "2026-10-02 10:19:00" }),
    ]],
    ["u.accountid", [host(501, "Sarah", "Big Yard"), host(502, "Tom", "Paddock"), host(503, "Ava", ""), host(504, "Liam", "Meadow"), host(505, "Zoe", "Creek")]],
  ]);
  invoiceFiles([501, 502, 504]);
  const paid = await payouts.list({ month: 9, year: 2026, state: "paid" }, PAGE, false);
  const statusOf = Object.fromEntries(paid.rows.map((r) => [r.id, r.status]));
  assert.deepEqual(statusOf, {
    501: "paid", // money transferred, invoice there
    502: "zero", // the debits were as large as the credits: nothing was transferred, invoice there
    503: "no_invoice", // paid, but the host's app has no invoice to show
    504: "more_to_settle", // newer rows in the same month are not settled yet - this comes first
    505: "no_invoice", // settled at $0.00 (never below), but the invoice is missing: the file is the action
  });
  assert.equal(paid.rows.find((r) => r.id === 505).amount_cents, 0, "never below $0.00");
  assert.equal(paid.total, 5);

  const toPay = await payouts.list({ month: 9, year: 2026, state: "to_pay" }, PAGE, false);
  assert.deepEqual(toPay.rows.map((r) => [r.id, r.status]), [[504, null]], "a month still to pay has no paid state");
});

test("every column sorts on the server: a missing value last both ways, the host id settles a tie", () => {
  const row = (id, o = {}) => ({
    id,
    host: { name: o.name || `Host ${id}`, spaces: o.spaces ?? "Yard", bank: o.bank || { on_file: true, changed_recently: false } },
    credits_cents: o.credits ?? 1000,
    debits_cents: o.debits ?? 0,
    amount_cents: o.amount ?? 1000,
    paid_at: o.paid_at === undefined ? "2026-10-02T10:15:00.000Z" : o.paid_at,
    invoice: { exists: o.invoice ?? true },
    status: o.status === undefined ? "paid" : o.status,
  });
  const order = (rows, sort, dir) => payouts.sortRows(rows.map((r) => ({ ...r })), sort, dir).map((r) => r.id);
  const cases = {
    credits_cents: [[row(1, { credits: 500 }), row(2, { credits: 900 }), row(3, { credits: 500 })], [1, 3, 2], [2, 3, 1]],
    debits_cents: [[row(1, { debits: 300 }), row(2, { debits: 0 }), row(3, { debits: 700 })], [2, 1, 3], [3, 1, 2]],
    amount_cents: [[row(1, { amount: 0 }), row(2, { amount: 2500 }), row(3, { amount: 900 })], [1, 3, 2], [2, 3, 1]],
    name: [[row(1, { name: "zoe" }), row(2, { name: "Ava" }), row(3, { name: "liam" })], [2, 3, 1], [1, 3, 2]],
    host_id: [[row(3), row(1), row(2)], [1, 2, 3], [3, 2, 1]],
    spaces: [[row(1, { spaces: "" }), row(2, { spaces: "Meadow" }), row(3, { spaces: "big Yard" })], [3, 2, 1], [2, 3, 1]],
    paid_at: [[row(1, { paid_at: null }), row(2, { paid_at: "2026-10-03T09:00:00.000Z" }), row(3, { paid_at: "2026-10-01T09:00:00.000Z" })], [3, 2, 1], [2, 3, 1]],
    invoice: [[row(1, { invoice: false }), row(2, { invoice: true }), row(3, { invoice: false })], [2, 1, 3], [3, 1, 2]],
    bank: [[row(1, { bank: { on_file: false, changed_recently: false } }), row(2, { bank: { on_file: true, changed_recently: true } }), row(3)], [3, 2, 1], [1, 2, 3]],
    status: [[row(1, { status: "more_to_settle" }), row(2, { status: "zero" }), row(3, { status: "no_invoice" }), row(4, { status: "paid" }), row(5, { status: null })], [4, 2, 3, 1, 5], [1, 3, 2, 4, 5]],
  };
  assert.deepEqual(Object.keys(cases).sort(), Object.keys(payouts.SORTS).sort(), "every sort key is proved");
  for (const [key, [rows, asc, desc]] of Object.entries(cases)) {
    assert.deepEqual(order(rows, key, "asc"), asc, `${key} ascending`);
    assert.deepEqual(order(rows, key, "desc"), desc, `${key} descending`);
  }
});

test("the page is cut after the whole month is sorted, and the status sorts in the colour key's order", async () => {
  fakeQueries([
    ["FROM dtm_transaction t WHERE t.is_paid = '0'", [sums(504, 0, 1500)]],
    ["FROM dtm_transaction t WHERE t.is_paid = '1'", [sums(501, 14200, 400, { paid_at: "2026-10-02 10:15:00" }), sums(502, 3000, 3000, { paid_at: null }), sums(503, 5000, 0, { paid_at: "2026-10-02 10:17:00" }), sums(504, 8000, 0, { paid_at: "2026-10-02 10:18:00" })]],
    ["u.accountid", [host(501, "Sarah", "Big Yard"), host(502, "Tom", "Paddock"), host(503, "Ava", ""), host(504, "Liam", "Meadow")]],
  ]);
  invoiceFiles([501, 502, 504]);
  const first = await payouts.list({ month: 9, year: 2026, state: "paid" }, { offset: 0, limit: 2, sort: "status", order: "asc" }, false);
  const second = await payouts.list({ month: 9, year: 2026, state: "paid" }, { offset: 2, limit: 2, sort: "status", order: "asc" }, false);
  assert.deepEqual([...first.rows, ...second.rows].map((r) => [r.id, r.status]), [[501, "paid"], [502, "zero"], [503, "no_invoice"], [504, "more_to_settle"]]);
  assert.equal(first.total, 4, "the count at the top is the whole month's, not the page's");
  const byPaidOn = await payouts.list({ month: 9, year: 2026, state: "paid" }, { offset: 0, limit: 25, sort: "paid_at", order: "asc" }, false);
  assert.deepEqual(byPaidOn.rows.map((r) => r.id), [501, 503, 504, 502], "a month with no paid date goes last");
  assert.ok(asked.every((sql) => /^\s*SELECT/i.test(sql)), "the list only reads");
});

test("the list request takes every sort key, and nothing else", () => {
  for (const sort of Object.keys(payouts.SORTS)) {
    assert.equal(payoutsList.validate({ month: 9, year: 2026, state: "paid", sort, order: "asc" }).error, undefined, sort);
  }
  assert.ok(payoutsList.validate({ month: 9, year: 2026, sort: "fingerprint" }).error, "a key the list does not offer is refused");
});
