const { test } = require("node:test");
const assert = require("node:assert/strict");
const gateway = require("../src/services/gateway.service");
const { readSettlement } = require("../src/modules/finance/finance.provider-reader");

const payment = { id: 12, payment_method: "1", paid_from_other: "19.95", payment_intent: "pi_test123" };
const charge = {
  id: "ch_test123", paid: true, captured: true, currency: "aud", amount: 1995, amount_captured: 1995,
  balance_transaction: { id: "txn_123", amount: 1995, currency: "aud", fee: 61, net: 1934, status: "available" },
};
const stripe = { id: "pi_test123", status: "succeeded", currency: "aud", latest_charge: charge, metadata: { private: "never persist" } };
const amount = value => ({ currency_code: "AUD", value });
const cap = {
  id: "123456789ABCDEFGH", status: "COMPLETED", amount: amount("19.95"),
  seller_receivable_breakdown: { gross_amount: amount("19.95"), paypal_fee: amount("0.74"), net_amount: amount("19.21") },
  payer: { name: "never persist" },
};
const pp = { ...payment, payment_method: "0", payment_intent: "ABCDEFGHI12345678", payment_response: JSON.stringify({ purchase_units: [{ payments: { captures: [{ id: cap.id }] } }] }) };

test("Stripe stores only a matched charge and the exact reported fee and net", async t => {
  t.mock.method(gateway, "stripeConfigured", () => true);
  const get = t.mock.method(gateway, "stripeGet", async () => ({ ok: true, status: 200, body: stripe }));
  const row = await readSettlement(payment);
  assert.equal(get.mock.calls.length, 1);
  assert.match(get.mock.calls[0].arguments[0], /pi_test123.*balance_transaction/);
  assert.deepEqual([row.status, row.reference, row.paid_cents, row.fee_cents, row.net_cents], ["synced", charge.id, 1995, 61, 1934]);
  assert.equal(row.response.status, "succeeded");
  assert.equal(row.response.http_status, 200);
  assert.doesNotMatch(JSON.stringify(row), /private|never persist/);
});

test("a completed PayPal capture uses the actual seller breakdown and rejects a second capture", async t => {
  t.mock.method(gateway, "paypalConfigured", () => true);
  const get = t.mock.method(gateway, "paypalGet", async () => ({ ok: true, status: 200, body: cap }));
  const result = await readSettlement(pp);
  assert.deepEqual([result.status, result.reference, result.paid_cents, result.fee_cents, result.net_cents], ["synced", cap.id, 1995, 74, 1921]);
  assert.doesNotMatch(JSON.stringify(result), /never persist|payer/);
  const response = { purchase_units: [{ payments: { captures: [cap, cap] } }] };
  assert.equal((await readSettlement({ ...pp, payment_response: response })).status, "review");
  assert.equal(get.mock.calls.length, 1);
  get.mock.mockImplementation(async () => ({ ok: true, status: 200, body: { id: pp.payment_intent, ...response } }));
  assert.equal((await readSettlement({ ...pp, payment_response: null })).status, "review");
});

test("PayPal partial, wrong currency, mismatched capture, fractional cents and negative replies never become zero fees", async t => {
  t.mock.method(gateway, "paypalConfigured", () => true);
  for (const update of [{ id: "OTHER" }, { status: "PENDING" }, { amount: amount("4.10") },
    ...[{ paypal_fee: amount("-0.12") }, { paypal_fee: { currency_code: "USD", value: "0.74" } },
      { net_amount: amount("19.211") }, { net_amount: null }, { net_amount: amount("10.10") }].map(item => ({ seller_receivable_breakdown: { ...cap.seller_receivable_breakdown, ...item } }))]) {
    const get = t.mock.method(gateway, "paypalGet", async () => ({ ok: true, status: 200, body: { ...cap, ...update } }));
    const result = await readSettlement(pp);
    assert.notEqual(result.status, "synced");
    assert.equal(result.fee_cents, undefined);
    get.mock.restore();
  }
});

test("Stripe rejects mismatched totals, guessed amounts, wrong reference, currency and missing settlement", async t => {
  t.mock.method(gateway, "stripeConfigured", () => true);
  for (const delta of [{ id: "pi_other" }, { status: "processing" }, { latest_charge: null }, { latest_charge: { ...charge, paid: false } },
    ...[{ currency: "usd" }, { fee: null }, { amount: 1994 }, { net: 1933 }, { fee: -1 }, { fee: 61.5 }].map(update => ({ latest_charge: { ...charge, balance_transaction: { ...charge.balance_transaction, ...update } } }))]) {
    const get = t.mock.method(gateway, "stripeGet", async () => ({ ok: true, status: 200, body: { ...stripe, ...delta } }));
    const result = await readSettlement(payment);
    assert.notEqual(result.status, "synced");
    assert.equal(result.net_cents, undefined);
    get.mock.restore();
  }
});

test("no guessed legacy or wallet match, only safe transient statuses and no raw provider error", async t => {
  t.mock.method(gateway, "stripeConfigured", () => true);
  const get = t.mock.method(gateway, "stripeGet", async () => ({ ok: false, status: 429, body: { error: "never persist" } }));
  for (const method of ["2", "constructor", "__proto__"]) {
    assert.equal((await readSettlement({ ...payment, payment_method: method })).status, "skipped");
  }
  assert.equal((await readSettlement({ ...payment, payment_intent: "" })).status, "review");
  assert.equal((await readSettlement(payment, { signal: AbortSignal.abort() })).status, "retry");
  assert.equal(get.mock.calls.length, 0);
  const result = await readSettlement(payment);
  assert.equal(result.status, "retry");
  assert.equal(result.response.http_status, 429);
  assert.doesNotMatch(JSON.stringify(result), /never persist/);
});
