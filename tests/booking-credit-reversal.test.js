const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const { amounts } = require("../src/modules/bookings/bookings.settlement");
const { adjust } = require("../src/modules/bookings/bookings.reversecredit");
const cancellation = require("../src/modules/bookings/bookings.cancel");

/* Owner, 8 December 2026 ("meko kahi bhi missmatch nhi chiayye"): the guest's figure is what was
   paid less the $1 fee, and BOTH host figures are the host's own share - total less the fee and
   the commission (the completion cron's calculateHostTransaction). The old 80%-of-total host credit
   proposed $1.87 on a $2.34 booking whose host share is $1.07, and $18.40 for request J's $18.00. */
test("the guest gets the price less the $1 fee, and the host's debit and credit are both the host's own share", () => {
  assert.deepEqual(amounts({ sub_total: "21.00", total_price: "21.00", service_fee: "1.00", sniffspace_fee: "4.00", payment_method: "1" }),
    { guest: 2000, wallet: 2000, giftCard: 0, giftCardId: 0, hostShare: 1600, hostDebit: 1600, hostCredit: 1600 });
  assert.deepEqual(amounts({ sub_total: "2.34", total_price: "2.34", service_fee: "1.00", sniffspace_fee: "0.27", payment_method: "1" }),
    { guest: 134, wallet: 134, giftCard: 0, giftCardId: 0, hostShare: 107, hostDebit: 107, hostCredit: 107 });
});

for (const side of ["guest", "host"]) {
  test(side + " credit permits a partial debit, prevents replay and limits the remaining amount", async t => {
    const booking = { id: 10, booking_id: "50010", user_id: 21, space_owner_id: 22, booking_date: new Date("2026-11-20T00:00:00Z") };
    const owner = side === "guest" ? 21 : 22;
    const events = [];
    const entries = [];
    let balance = 3500;
    t.mock.method(cancellation, "loadBooking", async () => booking);
    t.mock.method(cancellation, "writeBookingActivity", async ({ metadata }) => { events.push({ metadata }); });
    t.mock.method(sequelize, "transaction", async fn => fn ? fn({}) : { commit: async () => {} });
    t.mock.method(sequelize, "query", async (sql, { replacements: v }) => {
      if (sql.includes("GET_LOCK")) return [[{ got: 1 }]];
      if (sql.includes("RELEASE_LOCK")) return [[]];
      if (sql.includes("SELECT id, amount, description")) {
        assert.equal(v.owner, owner);
        assert.ok(sql.includes("userid = :owner AND booking_id IN (:keys) AND type = 'c'"));
        return [v.rowId === 55 ? [{ id: 55, amount: "50.00", description: "Original credit" }] : []];
      }
      if (sql.includes("AS reversal_id")) return [[]];
      if (sql.includes("SELECT metadata")) return [events];
      if (sql.startsWith("SELECT") && sql.includes("balance")) return [[{ id: 1, balance: balance / 100 }]];
      if (sql.includes("INSERT INTO")) { entries.push(v); balance = Math.round(Number(v.balance) * 100); return [101, 1]; }
      throw new Error("Unexpected statement");
    });
    const actor = { id: 3 };
    const quote = await adjust(10, side, 55, null, actor);
    assert.equal(quote.data.max_cents, side === "guest" ? 3500 : 5000);
    assert.equal((await adjust(10, side, 89, null, actor)).code, 404);
    const instruction = { amount_cents: 1000, expected_balance_cents: 3500, expected_remaining_cents: 5000, reason: "Correct booking credit" };
    assert.equal((await adjust(10, side, 55, instruction, actor)).data.balance_cents, 2500);
    assert.equal((await adjust(10, side, 55, instruction, actor)).code, 409);
    const updated = await adjust(10, side, 55, null, actor);
    assert.equal(updated.data.debited_cents, 1000);
    assert.equal(updated.data.remaining_cents, 4000);
    assert.equal((await adjust(10, side, 55, { ...instruction, amount_cents: 4500, expected_balance_cents: 2500, expected_remaining_cents: 4000 }, actor)).code, 400);
    assert.equal(entries.length, 1);
    assert.equal(events[0].metadata.credit_row, 55);
    assert.equal(events[0].metadata.debit_row, 101);
  });
}
