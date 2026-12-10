// Booking cancel + manual refund QC: the copied app code is still the app's, the
// app's rules decide every outcome (both sides, before / inside 3 hours, started,
// completed, gift card, coupon, free), who may do what, and every validation
// message at its boundaries. Since 26 Nov 2026 an admin cancel tells nobody (owner:
// no email, push or SMS), so bookings.mail.js is no longer called by any screen;
// its "emails:" tests below still cover it until the owner decides whether to
// remove it. The money rows are in bookings-cancel-money-qc.test.js; this file
// never touches a database.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const guard = require("../src/services/send-guard.service");
const { sequelize } = require("../src/bootstrap/database");
const { identity } = require("../src/services/identity.service");
const cancellation = require("../src/modules/bookings/bookings.cancel");
const refunds = require("../src/modules/bookings/bookings.refunds");
const mail = require("../src/modules/bookings/bookings.mail");
const copier = require("../scripts/copy-app-cancel-rules");
const { renderBookingEmail } = require("../src/modules/bookings/app/mailtemplates/emailChange/bookingEmail");
const fakeDb = require("./_fake-db");

const { SNIFF_NODE_SRC: APP, NOT_FOUND } = require("../scripts/sibling-repos");
const OURS = path.join(__dirname, "../src/modules/bookings/app");
const read = (p) => fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n");

test("the copied app code is the app's, character for character (re-run scripts/copy-app-cancel-rules.js, never edit)", (t) => {
  if (!fs.existsSync(APP)) return t.skip(NOT_FOUND);
  assert.equal(read(path.join(OURS, "cancelRules.js")), copier.build(read(copier.SOURCE)), "cancelRules.js differs from sniff-node - run node scripts/copy-app-cancel-rules.js");
  for (const f of ["emailChange/bookingEmail.js", "booking/guestRatingChip.js", "shared/emailLayout.js", "shared/emailTheme.js", "booking/invitation-cancelled.js", "booking/priceLabelHelpers.js"]) {
    assert.equal(read(path.join(OURS, "mailtemplates", f)), read(path.join(APP, "mailtemplates", f)), `${f} differs from sniff-node - copy it again`);
  }
});

/* ---------------- the app's rules ---------------- */

const FUTURE = new Date("2099-03-01T00:00:00.000Z");
const PAST = new Date("2020-03-01T00:00:00.000Z");
const B = (o = {}) => ({
  id: 47062, booking_id: "50047062", booking_status: "1", booking_date: FUTURE, checkin_time: "10:00 am", booking_time_zone: "+11:00", space_name: "Big Yard",
  total_price: "21.00", sub_total: "21.00", service_fee: "1.00", sniffspace_fee: "4.00", dog_fee: "0.00", payment_method: "1", paid_from_wallet: "0.00", paid_from_other: "21.00",
  discountamout: 0, discount_type: "", discount_id: 0, discount_liability: "", ...o,
});
const decide = (b, side, credit = 0) => cancellation.decide(b, side, new Map(), credit);

test("rules: more than 3 hours ahead - both sides refund what was paid less the $1 fee; the host is untouched", () => {
  for (const side of ["guest", "host"]) {
    const d = decide(B(), side);
    assert.equal(d.timing, "before");
    assert.equal(d.within_three_hours, false);
    assert.equal(d.refund.rule_cents, 2000);
    assert.equal(d.refund.wallet_cents, 2000, "what the guest's SniffBank is credited");
    assert.equal(d.refund.cap_cents, 2000);
    assert.equal(d.host.kind, "none");
  }
});

test("rules: started - the guest gets nothing and the host is paid; the host's side refunds in full and charges the commission", () => {
  const g = decide(B({ booking_date: PAST }), "guest");
  assert.equal(g.timing, "started");
  assert.equal(g.within_three_hours, true);
  assert.equal(g.refund.rule_cents, 0);
  assert.match(g.refund.rule_note, /nothing back inside 3 hours/);
  assert.deepEqual([g.host.kind, g.host.type, g.host.amount_cents], ["late_guest_credit", "c", 1600]);
  assert.equal(g.host.description, "Booking id 50047062 cancelled by the guest within 3 hours - paid to host");
  const h = decide(B({ booking_date: PAST }), "host");
  assert.equal(h.refund.rule_cents, 2000);
  assert.deepEqual([h.host.kind, h.host.type, h.host.amount_cents, h.host.description], ["late_host_debit", "d", 400, "Booking cancel for Big Yard"]);
});

test("rules: completed - the host's side refunds and takes back the earnings (only if they were credited); the guest's side changes nothing", () => {
  const done = B({ booking_status: "4", booking_date: PAST });
  const withCredit = decide(done, "host", 1600);
  assert.equal(withCredit.completed, true);
  assert.equal(withCredit.refund.rule_cents, 2000);
  assert.deepEqual([withCredit.host.kind, withCredit.host.type, withCredit.host.amount_cents], ["completed_reversal", "d", 1600]);
  assert.equal(withCredit.host.description, "Sniffspace - Debit for Booking id 50047062 cancellation");
  assert.equal(decide(done, "host", 1000).host.amount_cents, 1000, "never more than was credited");
  const noCredit = decide(done, "host", 0);
  assert.equal(noCredit.host.kind, "none");
  assert.match(noCredit.host.note, /No completion credit/);
  const guest = decide(done, "guest", 1600);
  assert.equal(guest.refund.rule_cents, 0);
  assert.equal(guest.host.kind, "none");
  assert.match(guest.host.note, /keeps what they earned/);
});

test("rules: a gift card's share goes back onto the card; a coupon is never refunded; a free booking gives nothing", () => {
  const gift = decide(B({ total_price: "26.00", sub_total: "26.00", payment_method: "0", paid_from_other: "0.00", discount_type: "gift", discount_id: 80, discountamout: 24 }), "guest");
  assert.deepEqual([gift.refund.rule_cents, gift.refund.gift_card_cents, gift.refund.wallet_cents, gift.refund.cap_cents], [2500, 2400, 100, 2500]);
  const coupon = decide(B({ discount_type: "coupon", discount_id: 5, discountamout: 3, paid_from_other: "18.00" }), "guest");
  assert.equal(coupon.refund.cap_cents, 1700, "what was paid less the fee: 21 - 3 coupon - 1");
  assert.ok(coupon.refund.rule_cents <= 1700);
  assert.equal(coupon.refund.gift_card_cents, 0);
  const free = decide(B({ total_price: "16.00", sub_total: "16.00", payment_method: "3", paid_from_other: "0.00", discount_type: "coupen", discount_id: 9, discountamout: 16 }), "host");
  assert.deepEqual([free.refund.rule_cents, free.refund.cap_cents], [0, 0]);
});

test("rules: a check-in time that cannot be read is treated as started (stricter for the guest)", () => {
  const g = decide(B({ checkin_time: "noon" }), "guest");
  assert.equal(g.timing, "unknown");
  assert.equal(g.refund.rule_cents, 0);
  const h = decide(B({ checkin_time: "noon" }), "host");
  assert.equal(h.refund.rule_cents, 2000);
});

test("ledger wording is live's own for every way a refund can go back", () => {
  assert.equal(refunds.METHODS.bank.debit, "Sniffspace transferred the balance to your bank account");
  assert.equal(refunds.METHODS.card.debit, "Refund to credit card");
  assert.equal(refunds.METHODS.paypal.debit, "Sniffspace transferred the balance to your paypal account");
  assert.equal(refunds.METHODS.credit.debit, null, "a Sniffspace credit stays in the wallet");
});

/* ---------------- routes ---------------- */

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 7, name: "Booking viewer", access_level: "admin", access_type: "selected" },
  { id: 8, name: "Booking canceller", access_level: "admin", access_type: "selected" },
];
const ACTIONS = [
  { id: 300, module_key: "mod_adminbooking", action: "booking_list" },
  { id: 301, module_key: "mod_adminbooking", action: "booking_cancel" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const FP = "0123456789abcdef0123456789abcdef";
const GOOD = { side: "guest", reason: "Rain", fingerprint: FP };

let db;
let calls;
const saved = {};
beforeEach(() => {
  authHelper.resetLockouts();
  calls = [];
  Object.assign(saved, { preview: cancellation.preview, cancel: cancellation.cancel, markSent: refunds.markSent, closeRefund: refunds.closeRefund, check: laravel.checkEmailPassword });
  cancellation.preview = async (...args) => (calls.push({ name: "preview", args }), { status: "1", code: 200, type: "ok", message: "ok", data: { side: args[1] } });
  cancellation.cancel = async (...args) => (calls.push({ name: "cancel", args }), { status: "1", code: 200, type: "ok", message: "The booking is cancelled.", data: {} });
  refunds.markSent = async (...args) => (calls.push({ name: "markSent", args }), { status: "1", code: 200, type: "ok", message: "sent", data: {} });
  refunds.closeRefund = async (...args) => (calls.push({ name: "closeRefund", args }), { status: "1", code: 200, type: "ok", message: "closed", data: {} });
  db = fakeDb.install({ Roll: ROLES, ModuleAction: ACTIONS, RollAction: [{ roll_id: 7, action_id: 300 }, { roll_id: 8, action_id: 300 }, { roll_id: 8, action_id: 301 }], User: [person(1, 1), person(3, 7), person(4, 8)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  Object.assign(cancellation, { preview: saved.preview, cancel: saved.cancel });
  Object.assign(refunds, { markSent: saved.markSent, closeRefund: saved.closeRefund });
  laravel.checkEmailPassword = saved.check;
});

const as = async (id, { code = false } = {}) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  if (code) require("./_identity-access").unlock(token);
  const auth = (r) => r.set("Authorization", `Bearer ${token}`);
  return { get: (url) => auth(request(app).get(url)), post: (url, body) => auth(request(app).post(url)).send(body) };
};

test("the popup's preview is told whether THIS session has entered its access code (real names only after it)", async () => {
  require("./_identity-access").access._reset();
  await (await as(1)).get("/api/bookings/47062/cancellation?side=guest");
  await (await as(1, { code: true })).get("/api/bookings/47062/cancellation?side=host");
  const previews = calls.filter((c) => c.name === "preview").map((c) => c.args);
  assert.deepEqual(previews, [[47062, "guest", false], [47062, "host", true]]);
  require("./_identity-access").access._reset();
});

test("rights: signed out 401; cancelling needs bookings.cancel; a refund needs bookings.refund (no myAdmin action: 'all' roles only); the Refunds list is gone (owner 26 Nov)", async () => {
  assert.equal((await request(app).post("/api/bookings/47062/cancel").send(GOOD)).status, 401);
  const viewer = await as(3);
  assert.equal((await viewer.get("/api/bookings/47062/cancellation?side=guest")).status, 403);
  assert.equal((await viewer.post("/api/bookings/47062/cancel", GOOD)).status, 403);
  const canceller = await as(4);
  assert.equal((await canceller.get("/api/bookings/47062/cancellation?side=guest")).status, 200);
  assert.equal((await canceller.post("/api/bookings/47062/cancel", GOOD)).status, 200);
  assert.equal((await canceller.post("/api/bookings/47062/refund/sent", { method: "bank", amount_cents: 100, reference: "R1" })).status, 403, "booking_cancel does not grant refunds");
  assert.equal((await canceller.get("/api/refunds")).status, 404);
  const all = await as(1);
  assert.equal((await all.post("/api/bookings/47062/refund/sent", { method: "bank", amount_cents: 100, reference: "R1" })).status, 200);
  assert.equal((await all.get("/api/refunds")).status, 404, "no Refunds screen, so no list behind it");
});

test("cancel: every field is checked with a clear message, at its boundaries; the body reaches the service with its defaults", async () => {
  const a = await as(1);
  const bad = async (body, message) => {
    const res = await a.post("/api/bookings/47062/cancel", body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
    assert.match(res.body.message, message);
  };
  await bad({ ...GOOD, side: "admin" }, /for the guest or for the host/);
  await bad({ ...GOOD, side: undefined }, /for the guest or for the host/);
  await bad({ ...GOOD, reason: "" }, /Please enter a reason/);
  await bad({ ...GOOD, reason: "x".repeat(256) }, /up to 255 characters/);
  await bad({ ...GOOD, reason: "a<b" }, /can't contain < or >/);
  await bad({ ...GOOD, refunds: { abc: 100 } }, /per booking id/);
  await bad({ ...GOOD, refunds: { 47062: -1 } }, /cannot be below \$0\.00/);
  await bad({ ...GOOD, refunds: { 47062: 10000001 } }, /too large/);
  await bad({ ...GOOD, refunds: { 47062: 1.5 } }, /whole number of cents/);
  await bad({ ...GOOD, fingerprint: "abc" }, /Open the cancellation again/);
  for (const ok of [{ ...GOOD, reason: "x".repeat(255) }, { ...GOOD, refunds: { 47062: 0 } }, { ...GOOD, refunds: { 47062: 10000000 } }]) {
    assert.equal((await a.post("/api/bookings/47062/cancel", ok)).status, 200);
  }
  calls = [];
  await a.post("/api/bookings/47062/cancel", { ...GOOD, reason: "  Rain  " });
  const [id, body, actor] = calls[0].args;
  assert.equal(id, 47062);
  assert.deepEqual(body, { side: "guest", reason: "Rain", fingerprint: FP, refunds: {}, host_change: true });
  /* A popup opened before 26 Nov still sends the typed word, the "tell them" switch and a message: accepted, then dropped - nothing is sent. */
  calls = [];
  assert.equal((await a.post("/api/bookings/47062/cancel", { ...GOOD, confirm: "CANCEL", notify: true, message: "Sorry" })).status, 200);
  assert.deepEqual(calls[0].args[1], { side: "guest", reason: "Rain", fingerprint: FP, refunds: {}, host_change: true });
  assert.equal(actor.id, 1);
  assert.equal((await a.get("/api/bookings/47062/cancellation?side=both")).status, 400);
  assert.equal((await a.get("/api/bookings/0/cancellation?side=guest")).status, 400);
});

test("refund sent / closed: method, amount and reference checked at their boundaries; a Sniffspace credit needs no reference", async () => {
  const a = await as(1);
  const res = (body) => a.post("/api/bookings/47062/refund/sent", body);
  assert.match((await res({ method: "cash", amount_cents: 100 })).body.message, /Choose how the money was sent/);
  assert.match((await res({ method: "bank", amount_cents: 0, reference: "R" })).body.message, /at least \$0\.01/);
  assert.equal((await res({ method: "bank", amount_cents: 1, reference: "R" })).status, 200);
  assert.equal((await res({ method: "bank", amount_cents: 10000000, reference: "R" })).status, 200);
  assert.match((await res({ method: "bank", amount_cents: 10000001, reference: "R" })).body.message, /too large/);
  assert.match((await res({ method: "card", amount_cents: 100, reference: "" })).body.message, /payment reference/);
  assert.equal((await res({ method: "credit", amount_cents: 100 })).status, 200);
  assert.equal((await res({ method: "paypal", amount_cents: 100, reference: "r".repeat(50) })).status, 200);
  assert.match((await res({ method: "paypal", amount_cents: 100, reference: "r".repeat(51) })).body.message, /up to 50 characters/);
  assert.match((await a.post("/api/bookings/47062/refund/close", { reason: "" })).body.message, /Please enter a reason/);
  assert.equal((await a.post("/api/bookings/47062/refund/close", { reason: "Settled by phone" })).status, 200);
});

/* ---------------- the emails ---------------- */

const BOOKING = B({ id: 47062, user_id: 700, space_owner_id: 501, guest_firstname: "Donna", user_name: "Donna", checkout_time: "11:00 am", space_address: "1 Park St", parent_user_id: 0, ref_id: 0 });
const mailSetup = () => {
  const sent = [];
  const keep = { lookup: identity.lookup, query: sequelize.query, send: laravel.sendEmail, blocked: guard.isBlocked };
  identity.lookup = async (ids) => ({ ok: true, byId: new Map(ids.map((i) => [Number(i), { lastname: `Surname${i}`, email: `p${i}@example.com` }])) });
  sequelize.query = async (sql) => (/enquiry_emails/.test(sql) ? [[{ config_value: "admin1@example.com, admin2@example.com" }]] : [[]]);
  laravel.sendEmail = async (msg) => (sent.push(msg), { sent: true });
  return { sent, restore: () => Object.assign(identity, { lookup: keep.lookup }) && Object.assign(sequelize, { query: keep.query }) && Object.assign(laravel, { sendEmail: keep.send }) && Object.assign(guard, { isBlocked: keep.blocked }) };
};

test("emails: while sending is blocked nothing reaches Laravel and every outcome says so", async () => {
  const m = mailSetup();
  laravel.sendEmail = async () => {
    throw new Error("must not be called");
  };
  try {
    const out = await mail.sendCancellationEmails({ targets: [{ booking: BOOKING }], side: "guest", message: "Hi", admin: { name: "Rohit Admin" } });
    assert.deepEqual(out.map((o) => o.recipient), ["guest", "host", "admin list"]);
    assert.ok(out.every((o) => o.blocked === true && o.sent === false));
  } finally {
    m.restore();
  }
});

test("emails: the app's subjects and recipients, no credit line for the guest, the admin's message escaped above the support line", async () => {
  const m = mailSetup();
  guard.isBlocked = () => false;
  try {
    const out = await mail.sendCancellationEmails({ targets: [{ booking: BOOKING }], side: "host", message: "Refund of $20.00 on its way <script>alert(1)</script>", admin: { name: "Rohit Admin" } });
    assert.ok(out.every((o) => o.sent));
    const [guest, host, admin] = m.sent;
    assert.deepEqual([guest.to, guest.subject], ["p700@example.com", "Cancel Booking #50047062"]);
    assert.deepEqual([host.to, host.subject], ["p501@example.com", "Cancel Booking #50047062"]);
    assert.deepEqual([admin.to, admin.subject], [["admin1@example.com", "admin2@example.com"], "Booking #50047062 has been cancelled "]);
    assert.doesNotMatch(guest.html, /issued a credit|Credit details/);
    assert.match(guest.html, /A message from Sniffspace/);
    assert.match(guest.html, /Refund of \$20\.00 on its way &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(guest.html, /<script>alert/);
    assert.ok(guest.html.indexOf("A message from Sniffspace") < guest.html.indexOf("If you need help"));
    assert.match(host.html, /Donna Surname700/, "the host reads the guest's real name");
    assert.match(admin.html, /Rohit Admin \(admin, for the host\)/);
  } finally {
    m.restore();
  }
});

test("emails: a friend's booking cancelled on its own also tells the friend who invited them (the app's note)", async () => {
  const m = mailSetup();
  guard.isBlocked = () => false;
  try {
    await mail.sendCancellationEmails({ targets: [{ booking: { ...BOOKING, ref_id: 47000, parent_user_id: 650 } }], side: "guest", message: "", admin: { name: "Rohit Admin" } });
    const inviter = m.sent.find((x) => /^Invitation booking/.test(x.subject));
    assert.ok(inviter);
    assert.equal(inviter.to, "p650@example.com");
    assert.equal(inviter.subject, "Invitation booking #50047062 has been cancelled");
  } finally {
    m.restore();
  }
});

test("emails: the support line the admin's message is placed above still exists in the app's cancellation email", () => {
  const html = renderBookingEmail({ templatePath: "guest-booking-cancellation.html", replacements: { "[SUPPORTURL]": "https://example.com/support", "[BOOKINGNUMBER]": "1" }, siteUrl: "https://example.com", logoBaseUrl: "https://example.com/logo.png", meta: { refundAmount: 0 } });
  assert.ok(html.includes(mail.SUPPORT_MARK), "the app changed its support line - move the message placement");
  assert.equal(mail.withMessage(html, "").placed, true);
  assert.equal(mail.withMessage("<p>no support line</p>", "Hello").placed, false);
});

/* ---------------- dates written back, and one lock connection ---------------- */

test("dates: a date read from a row is written back as the same UTC text, whatever the machine's own zone (BUG-2811)", async () => {
  const { Sequelize } = require("sequelize");
  const { injectReplacements } = require("sequelize/lib/utils/sql");
  const seen = [];
  const keep = Sequelize.prototype.query;
  Sequelize.prototype.query = async (sql, options) => (seen.push(options), [[], 0]);
  try {
    const bad = new Date("not a date");
    const given = { d: new Date("2026-12-01T00:00:00.000Z"), ids: [1, 2], at: [new Date("2026-10-24T19:21:01.400Z")], s: "2026-10-25 06:21:01", n: null, bad };
    await sequelize.query("UPDATE t SET d = :d, s = :s WHERE id IN (:ids)", { replacements: given, transaction: "tx" });
    await sequelize.query("SELECT ?, ?", { replacements: [new Date("2026-01-31T13:00:00.000Z"), "x"] });
    await sequelize.query("SELECT 1");
    const [named, positional, none] = seen;
    assert.deepEqual({ ...named.replacements, bad: null }, { d: "2026-12-01 00:00:00", ids: [1, 2], at: ["2026-10-24 19:21:01"], s: "2026-10-25 06:21:01", n: null, bad: null });
    assert.equal(named.replacements.bad, bad, "an impossible date is left for Sequelize, unchanged");
    assert.equal(named.transaction, "tx", "every other option goes through");
    assert.ok(given.d instanceof Date, "the caller's own object is not changed");
    assert.deepEqual(positional.replacements, ["2026-01-31 13:00:00", "x"]);
    assert.equal(none, undefined);
    assert.equal(injectReplacements("SELECT :d", sequelize.dialect, named.replacements), "SELECT '2026-12-01 00:00:00'", "the text MySQL receives");
  } finally {
    Sequelize.prototype.query = keep;
  }
});

test("locks: a cancel holds ONE lock connection - the money locks reuse the family lock's, are released first, and only the outer one commits", async () => {
  const lockHelper = require("../src/helpers/lock.helper");
  const keep = { transaction: sequelize.transaction, query: sequelize.query };
  const run = async (gotFor) => {
    const opened = [];
    const steps = [];
    sequelize.transaction = async () => {
      const tx = { id: opened.length + 1, commits: 0, commit: async () => (tx.commits += 1) };
      opened.push(tx);
      return tx;
    };
    sequelize.query = async (sql, { replacements, transaction }) => {
      steps.push(`${/GET_LOCK/.test(sql) ? "get" : "release"} ${replacements.lockKey} on ${transaction.id}`);
      return [[{ got: gotFor(replacements.lockKey) }]];
    };
    const answer = await lockHelper.withNamedLocks(["booking-family:47062"], "Busy", async (connection) =>
      lockHelper.withNamedLocks(["wallet:700", "wallet:host:501"], "Busy", async () => "done", { on: connection }),
    );
    return { answer, opened, steps };
  };
  try {
    const free = await run(() => 1);
    assert.equal(free.answer, "done");
    assert.equal(free.opened.length, 1, "one connection for all three locks");
    assert.equal(free.opened[0].commits, 1, "committed once, by the outer call");
    assert.deepEqual(free.steps, ["get booking-family:47062 on 1", "get wallet:700 on 1", "get wallet:host:501 on 1", "release wallet:host:501 on 1", "release wallet:700 on 1", "release booking-family:47062 on 1"]);
    const busy = await run((key) => (key === "wallet:host:501" ? 0 : 1));
    assert.equal(busy.answer.code, 409);
    assert.equal(busy.opened.length, 1);
    assert.equal(busy.opened[0].commits, 1);
    assert.deepEqual(busy.steps.filter((s) => s.startsWith("release")), ["release wallet:700 on 1", "release booking-family:47062 on 1"], "what was taken is given back, nothing more");
  } finally {
    Object.assign(sequelize, keep);
  }
});
