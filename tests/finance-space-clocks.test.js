const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const ledger = require("../src/modules/finance/finance.ledger");
const sniffbank = require("../src/modules/finance/finance.sniffbank");
const { bookingContexts } = require("../src/modules/finance/finance.booking-context");
const { queries: bookingQueries } = require("../src/modules/bookings/bookings.queries");
const { bookingTrace } = require("../src/modules/finance/finance.banking");
const { queries: customerQueries } = require("../src/modules/customers/customers.queries");
const customers = require("../src/modules/customers/customers.helper");

test("ledger rows keep their original amounts and times and only use a uniquely linked space", async (t) => {
  const base = { userid: 42, type: "c", amount: "15.25", created_date: "2026-01-01 16:30:00", paid_date: "2026-01-01 16:30:00", is_paid: "1" }; // BUG-3326: paid_date holds the real moment, like created_date
  const entries = ["50099", "50093B", "0", "500110", "50093B", "50093B"].map((booking_id, index) => ({ ...base, booking_id, id: index + 1 }));
  entries[4].id = 29;
  entries[5].description = "Correction of transaction #29. Test correction";
  const bookings = [
    { id: 99, booking_id: "50093B", owner_id: 42, space_id: 20, state: "WA" },
    { id: 101, booking_id: "50093B", owner_id: 42, space_id: 29, state: "QLD" },
    { id: 110, booking_id: "500110", owner_id: 18, space_id: 58, state: "NSW" },
  ];
  const sql = t.mock.method(sequelize, "query", async (query) => {
    if (query.includes("COUNT(*) AS n")) return [[{ n: entries.length }]];
    if (query.includes("FROM dtm_transaction t")) return [entries];
    if (query.includes("JOIN dtm_booking b")) return [bookings];
    if (query.includes("FROM dtm_booking_logs")) return [[{ booking_row: 99, action: "CANCELLED", metadata: { host: { row_id: 29 } } }]];
    throw new Error("Unexpected database read");
  });
  const { rows } = await ledger.list({}, { order: "desc", limit: 25, offset: 0 });
  assert.equal(rows[0].amount_cents, 1525);
  assert.equal(rows[0].created_at, "2026-01-01T16:30:00.000Z");
  assert.match(rows[0].created_space_time, /02\/01\/2026.*12:30\s*am/i);
  assert.equal(rows[0].created_space_time, rows[0].paid_space_time);
  assert.equal(rows[0].paid_at, "2026-01-02T03:30:00.000Z", "the paid moment on the Sydney clock (03:30 AEDT)");
  assert.equal(rows[0].booking.id, 99);
  assert.equal(rows[1].booking.id, null);
  assert.equal(rows[1].created_space_time, null);
  assert.equal(rows[2].created_space_time, null);
  assert.equal(rows[3].created_space_time, null);
  assert.equal(rows[4].booking.id, 99);
  assert.equal(rows[4].created_space_time, rows[0].created_space_time);
  assert.equal(rows[5].booking.id, 99);
  assert.equal(sql.mock.callCount(), 4);
});

test("a friend's money trace asks for that visit's ledger key and preserves the shared public code", async (t) => {
  t.mock.method(bookingQueries, "one", async () => ({ id: 99, booking_id: "50093B", space_owner_id: 42, state: "WA" }));
  const wallet = t.mock.method(bookingQueries, "wallet", async () => [{ id: 21, created_date: "2026-01-01 16:30:00" }]);
  const host = t.mock.method(bookingQueries, "hostLedger", async () => []);
  const { data } = await bookingTrace(99);
  assert.deepEqual(wallet.mock.calls[0].arguments, [50099]);
  assert.deepEqual(host.mock.calls[0].arguments, [50099, "50093B", 42, 99]);
  assert.equal(data.booking.code, "50093B");
  assert.match(data.wallet_rows[0].occurred_space_time, /02\/01\/2026.*12:30\s*am/i);
});

test("a full page with one unambiguous host ledger key never reads the booking audit log", async (t) => {
  const entries = Array.from({ length: 25 }, (_, i) => ({ id: i + 1, userid: 42, booking_id: 50099 }));
  const sql = t.mock.method(sequelize, "query", async (query) => {
    assert.match(query, /JOIN dtm_booking b/);
    return [[{ id: 99, booking_id: "50093B", owner_id: 42, state: "WA" }]];
  });
  const matches = await bookingContexts(entries, "host");
  assert.equal(matches.size, 25);
  assert.equal(matches.get(entries[24]).id, 99);
  assert.equal(sql.mock.callCount(), 1);
});

test("wallet movements use the guest's matched booking and leave manual wallet credits without a space", async (t) => {
  const entry = { id: 1, userid: 10, booking_id: 50099, created_date: "2026-07-01 14:00:00", type: "d", amount: "2.50" };
  const sql = t.mock.method(sequelize, "query", async (query, { replacements }) => {
    if (query.includes("COUNT(*) AS n")) return [[{ n: 2 }]];
    if (query.includes("FROM dtm_dog_transaction t")) return [[entry, { ...entry, id: 2, booking_id: 0 }]];
    if (query.includes("JOIN dtm_booking b")) {
      assert.match(query, /user_id IN \(:owners\)/);
      assert.deepEqual(replacements.owners, [10]);
      return [[{ id: 99, owner_id: 10, booking_id: "50093B", state: "SA", space_id: 21 }]];
    }
    throw new Error("Unexpected database read");
  });
  const { rows } = await sniffbank.movements({}, { order: "desc", limit: 25, offset: 0 });
  assert.equal(rows[0].booking.id, 99);
  assert.equal(rows[0].amount_cents, 250);
  assert.match(rows[0].created_space_time, /01\/07\/2026.*11:30\s*pm/i);
  assert.equal(rows[1].created_space_time, null);
  assert.equal(sql.mock.callCount(), 3);
});

test("customer reminders carry the space clock only when a booking or listing was linked", async (t) => {
  t.mock.method(customerQueries, "one", async () => ({ access_level: "front" }));
  t.mock.method(customerQueries, "cronMarkers", async () => [
    { id: 3, type: 8, book_id: 99, at: "2026-01-02 03:30:00", linked_space_id: 20, state: "WA" },
    { id: 2, type: 13, at: "2026-01-02 03:30:00", linked_space_id: 20, state: "WA" },
    { id: 1, type: 36, book_id: 20, at: "2026-01-02 03:30:00" },
  ]);
  const { data } = await customers.messages(24, "cron");
  assert.equal(data.rows[0].at, "2026-01-02T03:30:00.000Z");
  assert.match(data.rows[0].space_time, /02\/01\/2026.*12:30\s*am/i);
  assert.equal(data.rows[1].space_time, data.rows[0].space_time);
  assert.equal(data.rows[2].space_time, null);
});
