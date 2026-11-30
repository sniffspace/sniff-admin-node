// Finance QC: the invoice (the old admin's page plan, sums and formats; a real PDF),
// the provider-fee reader (Stripe / PayPal, every path, never a real request), the
// payout email (blocked while the switch is on; the app's subject and the real
// address otherwise), who may do what, and every validation boundary. The money
// writes themselves are proven on a throwaway copy of live rows (CHANGE log); this
// file never touches a database.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const request = require("supertest");
const { unlock: unlockIdentityAccess } = require("./_identity-access");

const app = require("../src/bootstrap/app");
/* SniffBank's screens are switched off for now (owner, 26 Nov 2026) and /api/sniffbank is not mounted any more.
   Its router is still tested on its own, so it can come back unchanged. */
const sniffbankApp = require("express")()
  .use(require("express").json())
  .use("/api/sniffbank", require("../src/modules/finance/finance.routes").sniffbankRouter)
  .use(require("../src/middlewares/error.middleware"));
const appFor = (url) => (String(url).startsWith("/api/sniffbank") ? sniffbankApp : app);
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const guard = require("../src/services/send-guard.service");
const { identity } = require("../src/services/identity.service");
const gateway = require("../src/services/gateway.service");
const payouts = require("../src/modules/finance/finance.payouts");
const ledger = require("../src/modules/finance/finance.ledger");
const sniffbank = require("../src/modules/finance/finance.sniffbank");
const banking = require("../src/modules/finance/finance.banking");
const mail = require("../src/modules/finance/finance.payout-mail");
const { buildInvoice, pagePlan, spaceAddress, fixed } = require("../src/modules/finance/invoice/invoice.model");
const { renderInvoicePdf, LOGO } = require("../src/modules/finance/invoice/invoice.pdf");
const { fileNameOf } = require("../src/modules/finance/invoice/invoice.file");
const fakeDb = require("./_fake-db");

const { SNIFF_NODE_SRC: APP, OLD_SITE_DIR: OLD_SITE, NOT_FOUND } = require("../scripts/sibling-repos");
const read = (p) => fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const md5 = (p) => crypto.createHash("md5").update(fs.readFileSync(p)).digest("hex");

/* ---------------- copies ---------------- */

test("the payout email's files are the app's, character for character; the invoice logo is the old admin's", (t) => {
  if (!fs.existsSync(APP)) return t.skip(NOT_FOUND);
  for (const f of ["finance/payout.js", "shared/emailLayout.js", "shared/emailTheme.js"]) {
    assert.equal(read(path.join(__dirname, "../src/modules/finance/app/mailtemplates", f)), read(path.join(APP, "mailtemplates", f)), `${f} differs from sniff-node - copy it again`);
  }
  assert.equal(md5(LOGO), "da521ff63155fc01e1f114c92feca999", "media/branding/invoice-logo.png must be the old admin's templates/admin/images/main-logo.png");
  if (fs.existsSync(OLD_SITE)) assert.equal(md5(LOGO), md5(path.join(OLD_SITE, "templates/admin/images/main-logo.png")));
});

/* ---------------- the invoice ---------------- */

test("invoice: rows per page exactly as the old InvoicePdf::dataTable (measured on the old code: 13 / 14-17 / 17 / 18, then 23)", () => {
  const cases = { 0: [0], 1: [1], 13: [13], 14: [13, 1], 15: [14, 1], 16: [15, 1], 17: [16, 1], 18: [17, 1], 19: [17, 2], 20: [18, 2], 38: [18, 20], 41: [18, 23], 45: [18, 23, 4] };
  for (const [n, plan] of Object.entries(cases)) assert.deepEqual(pagePlan(Number(n)), plan, `${n} rows`);
});

test("invoice: the old model's address rule, number format and file name", () => {
  assert.equal(spaceAddress([]), "");
  assert.equal(spaceAddress([{ space_address: "1 Test Rd" }]), "1 Test Rd");
  assert.equal(spaceAddress([{ space_address: "1 Test Rd" }, { space_address: "2 Other Rd" }]), "Multiple Space");
  /* The old code compares the lower-cased text with the ORIGINAL texts: two spaces at "1 Test Rd" still read as several. */
  assert.equal(spaceAddress([{ space_address: "1 Test Rd" }, { space_address: "1 Test Rd" }]), "Multiple Space");
  assert.equal(spaceAddress([{ space_address: "1 test rd" }, { space_address: "1 test rd" }]), "1 test rd");
  assert.deepEqual([fixed(0), fixed(5), fixed(-2000), fixed(169900)], ["0.00", "0.05", "-20.00", "1699.00"]);
  assert.equal(fileNameOf(777, 9, 2026), "invoice_september_2026_777.pdf");
});

const RAW = (o = {}) => ({
  rows: [
    { booking_id: "50047001", type: "c", description: "Booking id 50047001 Completed", amount: "16.00", booking_date: "2026-09-03 00:00:00", sniffspace_fee: "4.00", service_fee: "1.00", sub_total: "21.00" },
    { booking_id: "50047003", type: "d", description: "Booking cancel for Test &amp; Co  Paddock", amount: "4.00", booking_date: "2026-09-12 00:00:00", sniffspace_fee: "4.00", service_fee: "1.00", sub_total: "21.00" },
  ],
  host: { host_name: "Test Host Person", account_no: "1000777", abn: "12345678901", business_name: "Test Paddock Pty Ltd" },
  addresses: [{ space_address: "1 Test  Road" }],
  payment: { paid_date: "2026-10-02 10:15:00", account_number: "******4321" },
  closing: { is_paid: "1", closing_balance: "44.00" },
  ...o,
});
const AT = { hostId: 777, month: 9, year: 2026, today: "2026-10-05" };

test("invoice: the old model's sums and words - debits subtracted, '$-' totals, '-$' debit rows, d-m-Y dates, ******last4, closing $0.00 once paid", () => {
  const inv = buildInvoice(RAW(), AT);
  assert.equal(inv.fileName, "invoice_september_2026_777");
  assert.equal(inv.statementPeriod, "September 2026");
  assert.equal(inv.issued, "October 05 2026");
  assert.deepEqual(inv.summary, ["Total Received: $0.00", "Service Charge: $0.00", "Host Payable: $12.00"]);
  assert.deepEqual(inv.pages[0].map((r) => [r.date, r.booking, r.bookingFees, r.serviceFees, r.hostPayable]), [
    ["03-09-2026", "Booking #50047001", "$20.00", "$4.00", "$16.00"],
    ["12-09-2026", "Booking #50047003", "-$20.00", "-$4.00", "-$4.00"],
  ]);
  assert.equal(inv.pages[0][1].description, "Booking cancel for Test & Co Paddock", "HTML read as the old page shows it");
  assert.equal(inv.host.address, "1 Test Road", "spaces collapse as in HTML");
  assert.deepEqual(inv.paymentLines, ["Payment Date: 02-10-2026", "Payment Amount: $12.00", "Paid to bank account number ending: ******4321", "Closing balance: $0.00"]);
  const unpaid = buildInvoice(RAW({ payment: null, closing: { is_paid: "0", closing_balance: "52.25" } }), AT);
  assert.deepEqual(unpaid.paymentLines, ["Payment Date: pending", "Payment Amount: $12.00", "Paid to bank account number ending: ", "Closing balance: $52.25"]);
  const negative = buildInvoice(RAW({ rows: [RAW().rows[1]] }), AT);
  assert.deepEqual(negative.summary, ["Total Received: $-20.00", "Service Charge: $-4.00", "Host Payable: $-4.00"]);
  const noAbn = buildInvoice(RAW({ host: { host_name: "A B", account_no: "1", abn: "", business_name: "Biz" } }), AT);
  assert.deepEqual([noAbn.host.abnLine, noAbn.host.businessLine], ["", ""], "no business name without an ABN, as the old model");
  assert.equal(buildInvoice(RAW({ rows: [] }), AT).empty, true);
});

const pdfPages = (buf) => (buf.toString("latin1").match(/\/Type \/Page\b/g) || []).length;

test("invoice: a real PDF with the old file's title, and as many pages as the old plan", async () => {
  const many = (n) => Array.from({ length: n }, (_, k) => ({ ...RAW().rows[0], booking_id: String(50047000 + k) }));
  const one = await renderInvoicePdf(buildInvoice(RAW(), AT));
  assert.equal(one.subarray(0, 5).toString(), "%PDF-");
  assert.match(one.toString("latin1"), /invoice_september_2026_777/);
  assert.equal(pdfPages(one), 1);
  assert.equal(pdfPages(await renderInvoicePdf(buildInvoice(RAW({ rows: many(20) }), AT))), 2);
  assert.equal(pdfPages(await renderInvoicePdf(buildInvoice(RAW({ rows: many(41) }), AT))), 3, "41 rows: the payment block moves to a third page, as on the old invoice");
  assert.equal(pdfPages(await renderInvoicePdf(buildInvoice(RAW({ rows: [] }), AT))), 1, "Record Not Found");
});

/* ---------------- the provider fee ---------------- */

const restoreFetch = gateway.transport.fetch;
afterEach(() => {
  gateway.transport.fetch = restoreFetch;
  gateway._cache.clear();
  gateway._resetToken();
});
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });

test("fee: never a real request from a test - without a stub the provider is not reached", async () => {
  process.env.STRIPE_SECRET_KEY = "sk_test_unit";
  const r = await gateway.stripeIntentFee("pi_Abc123");
  assert.equal(r.ok, false);
  assert.match(r.reason, /not reached from tests/);
});

test("fee: Stripe - the payment's own fee from its balance transaction (read only, pinned API version)", async () => {
  process.env.STRIPE_SECRET_KEY = "sk_test_unit";
  const seen = [];
  gateway.transport.fetch = async (url, opts) => (seen.push({ url, opts }), reply(200, { latest_charge: { id: "ch_1", amount: 16400, balance_transaction: { fee: 309 } } }));
  const r = await gateway.stripeIntentFee("pi_Abc123");
  assert.deepEqual([r.ok, r.fee_cents, r.gross_cents, r.reference, r.source], [true, 309, 16400, "ch_1", "stripe_payment"]);
  assert.equal(seen[0].url, "https://api.stripe.com/v1/payment_intents/pi_Abc123?expand[]=latest_charge.balance_transaction");
  assert.equal(seen[0].opts.method, undefined, "a GET");
  assert.equal(seen[0].opts.headers.Authorization, "Bearer sk_test_unit");
  assert.equal(seen[0].opts.headers["Stripe-Version"], "2024-06-20");
});

test("fee: Stripe's ledger - the guest's charge of exactly the amount, nearest the booking time", async () => {
  process.env.STRIPE_SECRET_KEY = "sk_test_unit";
  const at = new Date("2025-03-01T10:00:00Z");
  const t = Math.floor(at.getTime() / 1000);
  gateway.transport.fetch = async () =>
    reply(200, {
      data: [
        { id: "ch_far", status: "succeeded", amount: 2100, created: t + 86400, balance_transaction: { fee: 66 } },
        { id: "ch_near", status: "succeeded", amount: 2100, created: t + 60, balance_transaction: { fee: 67 } },
        { id: "ch_other", status: "succeeded", amount: 2200, created: t, balance_transaction: { fee: 68 } },
        { id: "ch_failed", status: "failed", amount: 2100, created: t, balance_transaction: null },
      ],
    });
  const r = await gateway.stripeLedgerFee({ customerId: "cus_1", amountCents: 2100, at });
  assert.deepEqual([r.ok, r.fee_cents, r.reference, r.source], [true, 67, "ch_near", "stripe_ledger"]);
  gateway.transport.fetch = async () => reply(200, { data: [] });
  assert.match((await gateway.stripeLedgerFee({ customerId: "cus_1", amountCents: 2100, at })).reason, /no \$21\.00 charge/);
});

test("fee: PayPal - the capture asked again from PayPal (OAuth once), then the order, then the ledger", async () => {
  process.env.PAYPAL_CLIENT_ID = "id";
  process.env.PAYPAL_CLIENT_SECRET = "secret";
  process.env.PAYPAL_MODE = "sandbox";
  delete process.env.PAYPAL_BASE_URL;
  const seen = [];
  gateway.transport.fetch = async (url) => {
    seen.push(url);
    if (url.endsWith("/v1/oauth2/token")) return reply(200, { access_token: "tok", expires_in: 3600 });
    if (url.includes("/v2/payments/captures/CAP1")) return reply(200, { id: "CAP1", seller_receivable_breakdown: { gross_amount: { value: "21.00" }, paypal_fee: { value: "0.89" } } });
    if (url.includes("/v2/payments/captures/")) return reply(404, {});
    if (url.includes("/v2/checkout/orders/ORD12345678901234")) return reply(200, { purchase_units: [{ payments: { captures: [{ id: "CAP2", seller_receivable_breakdown: { gross_amount: { value: "45.00" }, paypal_fee: { value: "1.47" } } }] } }] });
    if (url.includes("/v1/reporting/transactions")) {
      return reply(200, {
        transaction_details: [
          { transaction_info: { transaction_id: "T1", transaction_amount: { value: "30.00" }, fee_amount: { value: "-1.08" }, transaction_initiation_date: "2025-03-01T10:05:00+0000", transaction_status: "S" }, payer_info: { email_address: "someone@else.test" } },
          { transaction_info: { transaction_id: "T2", transaction_amount: { value: "30.00" }, fee_amount: { value: "-1.09" }, transaction_initiation_date: "2025-03-01T12:00:00+0000", transaction_status: "S" }, payer_info: { email_address: "guest@example.test" } },
        ],
      });
    }
    return reply(500, {});
  };
  const cap = await gateway.paypalPaymentFee({ captureId: "CAP1", orderId: null });
  assert.deepEqual([cap.fee_cents, cap.gross_cents, cap.reference, cap.source], [89, 2100, "CAP1", "paypal_payment"]);
  const order = await gateway.paypalPaymentFee({ captureId: "CAPGONE", orderId: "ORD12345678901234" });
  assert.deepEqual([order.fee_cents, order.gross_cents, order.reference], [147, 4500, "CAP2"]);
  const ledgerHit = await gateway.paypalLedgerFee({ amountCents: 3000, at: new Date("2025-03-01T10:00:00Z"), email: "guest@example.test" });
  assert.deepEqual([ledgerHit.fee_cents, ledgerHit.reference, ledgerHit.source], [109, "T2", "paypal_ledger"], "the guest's own payment wins over a nearer one by someone else");
  assert.equal(seen.filter((u) => u.endsWith("/v1/oauth2/token")).length, 1, "one token, reused");
  assert.ok(seen.every((u) => u.startsWith("https://api-m.sandbox.paypal.com/")));
});

test("fee: every failure answers why, never throws", async () => {
  process.env.STRIPE_SECRET_KEY = "sk_test_unit";
  gateway.transport.fetch = async () => reply(401, {});
  assert.match((await gateway.stripeIntentFee("pi_X")).reason, /refused the request: check the Stripe keys/);
  gateway.transport.fetch = async () => {
    const e = new Error("t");
    e.name = "TimeoutError";
    throw e;
  };
  assert.match((await gateway.stripeIntentFee("pi_X")).reason, /did not answer in time/);
  gateway.transport.fetch = async () => reply(200, { latest_charge: { id: "ch", amount: 100, balance_transaction: "txn_not_expanded" } });
  assert.match((await gateway.stripeIntentFee("pi_X")).reason, /no settled charge/);
});

test("fee: the share that goes with the amount returned - all of it for the whole payment", () => {
  const fee = { ok: true, fee_cents: 309, gross_cents: 16400 };
  assert.equal(gateway.shareOf(fee, 16400), 309);
  assert.equal(gateway.shareOf(fee, 20000), 309, "never more than the fee");
  assert.equal(gateway.shareOf(fee, 10000), 188);
  assert.equal(gateway.shareOf(fee, 1), 0);
  assert.equal(gateway.shareOf({ ok: false }, 100), 0);
});

/* ---------------- the payout email ---------------- */

test("payout email: nothing reaches Laravel while sending is blocked", async () => {
  const keep = laravel.sendEmail;
  laravel.sendEmail = async () => {
    throw new Error("must not be called");
  };
  try {
    assert.deepEqual(await mail.sendPayoutEmail({ hostId: 501, firstname: "Sarah", amountCents: 13800 }), { sent: false, blocked: true });
  } finally {
    laravel.sendEmail = keep;
  }
});

test("payout email: the app's subject and words, sent BY USER ID - the encryption service finds the host's real address itself (myAdmin's way)", async () => {
  const keep = { send: laravel.sendEmail, lookup: identity.lookup, blocked: guard.isBlocked };
  const sent = [];
  guard.isBlocked = () => false;
  identity.lookup = async () => {
    throw new Error("the payout email must not read the host's real details");
  };
  laravel.sendEmail = async (m) => (sent.push(m), { sent: true });
  try {
    assert.deepEqual(await mail.sendPayoutEmail({ hostId: 501, firstname: "Sarah", amountCents: 13800, invoiceUrl: "https://www.example.com/media/pdf/invoice/invoice_september_2026_501.pdf" }), { sent: true });
    assert.equal(sent[0].userId, 501);
    assert.equal(sent[0].to, undefined, "no address leaves Node");
    assert.equal(sent[0].subject, "Your Sniffspace payout is on its way");
    assert.match(sent[0].html, /Hi Sarah,/);
    assert.match(sent[0].html, /Your payment of \$138\.00 for completed bookings has been transferred/);
    assert.match(sent[0].html, /invoice_september_2026_501\.pdf/);
    laravel.sendEmail = async () => ({ sent: false, reason: "laravel_refused" });
    assert.deepEqual(await mail.sendPayoutEmail({ hostId: 501, firstname: "Sarah", amountCents: 100 }), { sent: false, reason: "laravel_refused" });
  } finally {
    Object.assign(laravel, { sendEmail: keep.send });
    identity.lookup = keep.lookup;
    guard.isBlocked = keep.blocked;
  }
});

/* ---------------- routes: rights and validation ---------------- */

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 7, name: "Finance viewer", access_level: "admin", access_type: "selected" },
  { id: 8, name: "Payer", access_level: "admin", access_type: "selected" },
  { id: 9, name: "Exporter", access_level: "admin", access_type: "selected" },
  { id: 10, name: "Invoicer", access_level: "admin", access_type: "selected" },
  { id: 11, name: "No finance access", access_level: "admin", access_type: "selected" },
];
const ACTIONS = [
  { id: 400, module_key: "mod_admintransaction", action: "transaction" },
  { id: 401, module_key: "mod_admintransaction", action: "mark_paid" },
  { id: 402, module_key: "mod_admintransaction", action: "mark_all_paid" },
  { id: 403, module_key: "mod_admintransaction", action: "export_transaction" },
  { id: 404, module_key: "mod_admintransaction", action: "generate_invoice" },
];
const grants = (roll, ids) => ids.map((action_id) => ({ roll_id: roll, action_id }));
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const FP = "0123456789abcdef0123456789abcdef";

let db;
let calls;
const kept = {};
const STUBS = {
  payouts: ["list", "detail", "bank", "markPaid", "markPaidMany", "remakeInvoice", "invoiceFile", "exportCsv"],
  ledger: ["list", "prepareExport", "writeExport"],
  sniffbank: ["guests", "movements", "guest", "credit", "transfer", "feePreview", "exportGuests"],
  banking: ["bookingTrace"],
};
const MODULES = { payouts, ledger, sniffbank, banking };
const okAnswer = (data = {}) => ({ status: "1", code: 200, type: "ok", message: "ok", data });
beforeEach(() => {
  authHelper.resetLockouts();
  calls = [];
  for (const [name, fns] of Object.entries(STUBS)) {
    for (const fn of fns) {
      kept[`${name}.${fn}`] = MODULES[name][fn];
      MODULES[name][fn] = async (...args) => {
        calls.push({ name: `${name}.${fn}`, args });
        if (fn === "list" || fn === "guests" || fn === "movements") return { rows: [], total: 0, summary: {}, month: {}, notice: null };
        if (fn === "invoiceFile") return null;
        if (fn === "prepareExport") return { status: "0", code: 404, type: "empty", message: "Nothing to export.", data: null };
        if (fn === "exportCsv" || fn === "exportGuests") return okAnswer({ csv: "a,b\r\n", file: "x.csv" });
        return okAnswer({});
      };
    }
  }
  kept.check = laravel.checkEmailPassword;
  db = fakeDb.install({
    Roll: ROLES,
    ModuleAction: ACTIONS,
    RollAction: [...grants(7, [400]), ...grants(8, [400, 401, 402]), ...grants(9, [400, 403]), ...grants(10, [400, 404])],
    User: [person(1, 1), person(3, 7), person(4, 8), person(5, 9), person(6, 10), person(7, 11)],
  });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  for (const [name, fns] of Object.entries(STUBS)) for (const fn of fns) MODULES[name][fn] = kept[`${name}.${fn}`];
  laravel.checkEmailPassword = kept.check;
});
/* CHANGE-2820 - a host's bank details need an access code; `as()` has entered one. */
const as = async (id, { withAccessCode = true } = {}) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  if (withAccessCode) unlockIdentityAccess(token);
  const auth = (r) => r.set("Authorization", `Bearer ${token}`);
  return { token, get: (url) => auth(request(appFor(url)).get(url)), post: (url, body) => auth(request(appFor(url)).post(url)).send(body) };
};

const auth404 = (token, method, url) => request(app)[method](url).set("Authorization", `Bearer ${token}`).send({});

test("SniffBank is switched off for now (owner 26 Nov): no list, no wallet, no credit or transfer through the admin API", async () => {
  const a = await as(1);
  for (const url of ["/api/sniffbank", "/api/sniffbank/700", "/api/sniffbank/banking/bookings/17"]) assert.equal((await auth404(a.token, "get", url)).status, 404, url);
  for (const url of ["/api/sniffbank/700/credit", "/api/sniffbank/700/transfer"]) assert.equal((await auth404(a.token, "post", url)).status, 404, url);
});
const PAID = { month: 9, year: 2026, fingerprint: FP, transferred: true };

test("rights: view / pay / invoice / export / adjust each need their own right; signed out is 401", async () => {
  assert.equal((await request(app).get("/api/payouts?month=9&year=2026")).status, 401);
  const viewer = await as(3);
  assert.equal((await viewer.get("/api/payouts?month=9&year=2026")).status, 200);
  assert.equal((await viewer.get("/api/transactions")).status, 200);
  assert.equal((await viewer.get("/api/sniffbank")).status, 200);
  assert.equal((await viewer.post("/api/payouts/501/paid", PAID)).status, 403);
  assert.equal((await viewer.get("/api/payouts/501/bank")).status, 403, "bank details are for the people who pay");
  assert.equal((await viewer.get("/api/payouts/export.csv?month=9&year=2026")).status, 403);
  assert.equal((await viewer.post("/api/payouts/501/invoice", { month: 9, year: 2026 })).status, 403);
  /* Owner, 26 Nov 2026: "Mark as paid" asks for the access code first - the invoice needs the host's real name. */
  const payerWithoutCode = await as(4, { withAccessCode: false });
  for (const [url, body] of [["/api/payouts/501/paid", PAID], ["/api/payouts/paid", { month: 9, year: 2026, transferred: true, hosts: [{ id: 501, fingerprint: FP }] }]]) {
    const locked = await payerWithoutCode.post(url, body);
    assert.equal(locked.status, 403, url);
    assert.equal(locked.body.type, "identity_locked");
    assert.match(locked.body.message, /access code/i);
  }
  const payer = await as(4);
  assert.equal((await payer.post("/api/payouts/501/paid", PAID)).status, 200);
  assert.equal((await payer.post("/api/payouts/paid", { month: 9, year: 2026, transferred: true, hosts: [{ id: 501, fingerprint: FP }] })).status, 200);
  assert.equal((await payer.get("/api/payouts/501/bank")).status, 200);
  assert.equal((await payer.post("/api/sniffbank/700/credit", { kind: "sniffspace", amount_cents: 100, note: "x", last_row_id: 1 })).status, 403, "finance.adjust has no old action: 'all' roles only");
  const exporter = await as(5);
  assert.equal((await exporter.get("/api/payouts/export.csv?month=9&year=2026")).status, 200);
  assert.equal(calls.find((c) => c.name === "payouts.exportCsv").args[2], false, "an exporter without finance.payout gets no bank details");
  const invoicer = await as(6);
  assert.equal((await invoicer.post("/api/payouts/501/invoice", { month: 9, year: 2026 })).status, 200);
  /* Making the invoice again also needs the code: it prints the host's real name (26 Nov 2026). */
  const invoicerWithoutCode = await as(6, { withAccessCode: false });
  const lockedInvoice = await invoicerWithoutCode.post("/api/payouts/501/invoice", { month: 9, year: 2026 });
  assert.equal(lockedInvoice.status, 403);
  assert.equal(lockedInvoice.body.type, "identity_locked");
  assert.match(lockedInvoice.body.message, /access code/i);
  assert.equal(calls.filter((c) => c.name === "payouts.remakeInvoice").length, 1, "only the session with the code reached the invoice");
  const all = await as(1);
  await all.get("/api/payouts/export.csv?month=9&year=2026");
  assert.equal(calls.filter((c) => c.name === "payouts.exportCsv").pop().args[2], true);
  assert.equal((await all.post("/api/sniffbank/700/credit", { kind: "sniffspace", amount_cents: 100, note: "x", last_row_id: 1 })).status, 200);
  assert.equal((await all.get("/api/payouts/501/invoice?month=9&year=2026")).status, 404, "no file yet: a clear 404");
});

test("banking trace: finance viewer can read, outsiders cannot, and provider lookup is opt-in", async () => {
  assert.equal((await request(sniffbankApp).get('/api/sniffbank/banking/bookings/17')).status, 401);
  assert.equal((await (await as(7)).get('/api/sniffbank/banking/bookings/17')).status, 403);
  const viewer = await as(3);
  assert.equal((await viewer.get('/api/sniffbank/banking/bookings/17')).status, 200);
  assert.equal(calls.find((c) => c.name === 'banking.bookingTrace').args[1], false);
  assert.equal((await viewer.get('/api/sniffbank/banking/bookings/17?check_provider=true')).status, 200);
  assert.equal(calls.filter((c) => c.name === 'banking.bookingTrace').at(-1).args[1], true);
  assert.equal((await viewer.get('/api/sniffbank/banking/bookings/0')).status, 400);
  assert.equal((await viewer.get('/api/sniffbank/banking/bookings/17?check_provider=invalid')).status, 400);
});

test("payout validation: month, year, fingerprint, the transferred tick, reference and note at their boundaries", async () => {
  const a = await as(1);
  const bad = async (url, body, message) => {
    const res = await a.post(url, body);
    assert.equal(res.status, 400, `${JSON.stringify(body).slice(0, 90)}`);
    assert.match(res.body.message, message);
  };
  await bad("/api/payouts/501/paid", { ...PAID, month: 0 }, /Choose a month/);
  await bad("/api/payouts/501/paid", { ...PAID, month: 13 }, /Choose a month/);
  await bad("/api/payouts/501/paid", { ...PAID, year: 2019 }, /from 2020/);
  await bad("/api/payouts/501/paid", { ...PAID, year: 2101 }, /up to 2100/);
  await bad("/api/payouts/501/paid", { ...PAID, fingerprint: "abc" }, /Open the host's month again/);
  await bad("/api/payouts/501/paid", { ...PAID, transferred: false }, /Tick the box/);
  await bad("/api/payouts/501/paid", { ...PAID, transferred: undefined }, /Tick the box/);
  await bad("/api/payouts/501/paid", { ...PAID, reference: "r".repeat(51) }, /up to 50 characters/);
  await bad("/api/payouts/501/paid", { ...PAID, note: "n".repeat(501) }, /up to 500 characters/);
  await bad("/api/payouts/501/paid", { ...PAID, reference: "a<b" }, /can't contain < or >/);
  await bad("/api/payouts/0/paid", PAID, /host id is not valid/);
  for (const ok of [{ ...PAID, month: 1 }, { ...PAID, month: 12 }, { ...PAID, year: 2020 }, { ...PAID, year: 2100 }, { ...PAID, reference: "r".repeat(50), note: "n".repeat(500) }]) {
    assert.equal((await a.post("/api/payouts/501/paid", ok)).status, 200);
  }
  const hosts = (n) => Array.from({ length: n }, (_, k) => ({ id: k + 1, fingerprint: FP }));
  await bad("/api/payouts/paid", { month: 9, year: 2026, transferred: true, hosts: [] }, /at least one host/);
  await bad("/api/payouts/paid", { month: 9, year: 2026, transferred: true, hosts: hosts(51) }, /up to 50 hosts/);
  await bad("/api/payouts/paid", { month: 9, year: 2026, transferred: true, hosts: [{ id: 1, fingerprint: FP }, { id: 1, fingerprint: FP }] }, /chosen twice/);
  assert.equal((await a.post("/api/payouts/paid", { month: 9, year: 2026, transferred: true, hosts: hosts(50) })).status, 200);
  assert.equal((await a.get("/api/payouts?month=9&year=2026&state=maybe")).status, 400);
  assert.equal((await a.get("/api/payouts?year=2026")).status, 400, "a month is required");
});

test("SniffBank validation: credit and transfer fields at their boundaries; the fee's three ways", async () => {
  const a = await as(1);
  const bad = async (url, body, message) => {
    const res = await a.post(url, body);
    assert.equal(res.status, 400, `${JSON.stringify(body).slice(0, 90)}`);
    assert.match(res.body.message, message);
  };
  const C = { kind: "sniffspace", amount_cents: 100, note: "Goodwill", last_row_id: 5 };
  await bad("/api/sniffbank/700/credit", { ...C, amount_cents: 0 }, /at least \$0\.01/);
  await bad("/api/sniffbank/700/credit", { ...C, amount_cents: 100001 }, /up to \$1000\.00/);
  await bad("/api/sniffbank/700/credit", { ...C, amount_cents: 1.5 }, /whole number of cents/);
  await bad("/api/sniffbank/700/credit", { ...C, note: "" }, /note/i);
  await bad("/api/sniffbank/700/credit", { ...C, kind: "booking" }, /cancelled booking the credit is for/);
  await bad("/api/sniffbank/700/credit", { ...C, booking_id: 9 }, /only named for a booking cancellation credit/);
  await bad("/api/sniffbank/700/credit", { ...C, last_row_id: undefined }, /Open the wallet again/);
  for (const ok of [{ ...C, amount_cents: 1 }, { ...C, amount_cents: 100000 }, { ...C, kind: "booking", booking_id: 9 }, { ...C, last_row_id: 0 }]) assert.equal((await a.post("/api/sniffbank/700/credit", ok)).status, 200);
  const T = { method: "bank", amount_cents: 1000, reference: "BANK-1", last_row_id: 5 };
  await bad("/api/sniffbank/700/transfer", { ...T, method: "cash" }, /Choose how the money was sent/);
  await bad("/api/sniffbank/700/transfer", { ...T, reference: "" }, /payment reference/);
  await bad("/api/sniffbank/700/transfer", { ...T, fee_mode: "manual" }, /fee from the provider's statement/);
  await bad("/api/sniffbank/700/transfer", { ...T, fee_mode: "manual", fee_cents: 35 }, /Say where the fee comes from/);
  await bad("/api/sniffbank/700/transfer", { ...T, fee_mode: "provider" }, /booking whose payment the fee comes from/);
  await bad("/api/sniffbank/700/transfer", { ...T, fee_mode: "none", fee_cents: 35 }, /only entered by hand/);
  for (const ok of [T, { ...T, fee_mode: "manual", fee_cents: 35, note: "Statement line 4" }, { ...T, fee_mode: "provider", booking_id: 9 }]) assert.equal((await a.post("/api/sniffbank/700/transfer", ok)).status, 200);
  calls = [];
  await a.post("/api/sniffbank/700/transfer", T);
  assert.deepEqual(calls[0].args[1], { method: "bank", amount_cents: 1000, reference: "BANK-1", last_row_id: 5, fee_mode: "none", note: "" }, "defaults filled in");
  assert.equal((await a.get("/api/sniffbank/700/fee?booking_id=9&amount_cents=1000")).status, 200);
  assert.equal((await a.get("/api/sniffbank/700/fee")).status, 400);
});

test("ledger and SniffBank lists: filters checked, ranges in order", async () => {
  const a = await as(1);
  assert.equal((await a.get("/api/transactions?kind=liability&type=debit&paid=yes&created_from=2026-09-01&created_to=2026-09-30&booking_from=2026-09-01&booking_to=2026-09-30&host_id=5")).status, 200);
  assert.equal((await a.get("/api/transactions?kind=other")).status, 400);
  assert.equal((await a.get("/api/transactions?created_from=2026-09-30&created_to=2026-09-01")).status, 400);
  assert.equal((await a.get("/api/transactions?created_from=2026-02-30")).status, 400, "a real day");
  assert.equal((await a.get("/api/sniffbank?balance=positive&sort=balance_cents&order=desc")).status, 200);
  assert.equal((await a.get("/api/sniffbank?balance=rich")).status, 400);
  assert.equal((await a.get("/api/sniffbank/movements?type=credit&guest_id=700&created_from=2026-09-01")).status, 200);
});

test("invoice: the old table's column rule (measured on real invoices) - a long line widens the details column, the table stays centred, and only past the page's edge does it wrap", () => {
  const PDFDocument = require("pdfkit");
  const { layoutFor, useFont } = require("../src/modules/finance/invoice/invoice.pdf");
  const doc = new PDFDocument({ size: [595.276, 841.89], margin: 0 });
  const row = (description) => ({ booking: "Booking #50047001", description });
  const widthOf = (s) => useFont(doc, "Helvetica", 10.5).widthOfString(s);
  const to = (target) => {
    let s = "Booking cancel for ";
    while (widthOf(`${s}a`) <= target) s += "a";
    return s;
  };
  const near = (a, b) => Math.abs(a - b) < 0.05;
  const standard = layoutFor(doc, [row("Booking id 50047001 Completed")]);
  assert.ok(near(standard.x0, 25.66) && near(standard.cols[1].fillW, 198.43) && standard.wrapAt === Infinity);
  const sculptured = layoutFor(doc, [row("Booking cancel for Sculptured Sniff Space")]);
  assert.ok(near(sculptured.cols[1].fillW, widthOf("Booking cancel for Sculptured Sniff Space") + 3.75), "details = the line + 3.75");
  assert.ok(near(sculptured.x0, (595.276 - (345.52 + sculptured.cols[1].fillW)) / 2), "still centred");
  const pastMargin = layoutFor(doc, [row(to(225))]);
  assert.ok(near(pastMargin.x0, 14.17) && pastMargin.wrapAt === Infinity, "past the margin but on the page: starts at the margin, one line, as the old one");
  const offPage = layoutFor(doc, [row("Booking cancel for Free range fun - Rural fenced tail-wagging terrain")]);
  assert.ok(near(offPage.x0, 14.17) && near(offPage.cols[4].fillX + offPage.cols[4].fillW, 595.276 - 14.17), "kept inside the margins");
  assert.ok(near(offPage.wrapAt, 595.276 - 2 * 14.17 - 345.52 - 3.75), "and the line wraps (the old table was cut off at the page's edge)");
});
