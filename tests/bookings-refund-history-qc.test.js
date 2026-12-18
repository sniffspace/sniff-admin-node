// Refund history (owner, 18 Dec 2026: "we should display the refund history/log on the booking detail"): every
// money action an admin took on one booking, newest first - what it was, when, who did it, why, and what moved on
// the guest wallet, the host earnings and the gift card. Read from the admin rows of dtm_booking_logs that each
// action writes in the same transaction as its ledger rows. SQL is stubbed; nothing touches a database.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const { sequelize } = require("../src/bootstrap/database");
const { queries } = require("../src/modules/bookings/bookings.queries");
const { identity } = require("../src/services/identity.service");
const fakeDb = require("./_fake-db");
const { unlock: unlockIdentityAccess, access: identityAccessStore } = require("./_identity-access");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 7, name: "Booking viewer", access_level: "admin", access_type: "selected" },
  { id: 8, name: "Spaces only", access_level: "admin", access_type: "selected" },
];
const ACTIONS = [
  { id: 300, module_key: "mod_adminbooking", action: "booking_list" },
  { id: 301, module_key: "mod_adminspace", action: "space_list" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const meta = (value) => JSON.stringify(value);
const ADMIN = { by: "admin", admin_id: 1, admin_name: "F1 L***" };
/* As the database answers: newest first (ORDER BY id DESC), UTC times. */
const ROWS = [
  { row_id: "907", action: "REFUND_CLOSED", created: "2026-12-18 03:00:00", metadata: meta({ ...ADMIN, reason: "Guest said keep it", was_cents: 2000 }) },
  { row_id: "906", action: "REFUND_SENT", created: "2026-12-18 02:00:00", metadata: meta({ ...ADMIN, method: "bank", reference: "EFT-1", note: "", amount_cents: 2000 }) },
  /* The old cancel's own "sent" note for the credit it made at the same moment: the cancel row already shows that money. */
  { row_id: "905", action: "REFUND_SENT", created: "2026-12-18 01:30:00", metadata: meta({ ...ADMIN, method: "credit", amount_cents: 2000, at_cancel: true }) },
  { row_id: "904", action: "HOST_CREDITED", created: "2026-12-18 01:00:00", metadata: meta({ by: "admin", admin_id: 3, admin_name: "F3 L***", row_id: 41009, amount: "18.00", description: "Credit for booking ID 50047062", note: "Gate was locked" }) },
  { row_id: "903", action: "CREDIT_REVERSED", created: "2026-12-17 23:00:00", metadata: meta({ by: "admin", admin_id: 1, side: "guest", credit_row: 90002, debit_row: 90004, amount_cents: 500, reason: "Over-refunded" }) },
  { row_id: "902", action: "CANCELLED", created: "2026-12-17 22:00:00", metadata: meta({ ...ADMIN, side: "guest", reason: "Owner asked", settlement_mode: "host_debit_guest_credit", moved_money: true, host: { type: "d", amount_cents: 1600, row_id: 41003 }, wallet_credit_cents: 2000, wallet_row: 90003, gift_card: { id: 4, restored_cents: 300 } }) },
  /* A cancellation that moved no money is in the booking's history, not in its refunds. */
  { row_id: "901", action: "CANCELLED", created: "2026-12-17 21:00:00", metadata: meta({ ...ADMIN, side: "host", reason: "Nothing paid", settlement_mode: "none", moved_money: false, host: null, wallet_credit_cents: 0, wallet_row: null, gift_card: null }) },
  { row_id: "900", action: "REFUND_RECORDED", created: "2026-12-17 20:00:00", metadata: meta({ ...ADMIN, reason: "Host&#39;s yard flooded", guest: { type: "c", amount_cents: 2000, row_id: 90002 }, host: { type: "d", amount_cents: 1600, row_id: 41002 }, gift_card: { amount_cents: 300 } }) },
  { row_id: "899", action: "CANCEL", created: "2026-12-17 19:00:00", metadata: meta({ ...ADMIN, wallet_credit_cents: 1500, wallet_row: 90001, host_entry: { kind: "debit", type: "d", amount_cents: 1200, row_id: 41001 } }) },
  { row_id: "898", action: "REFUND_RECORDED", created: "2026-12-17 18:00:00", metadata: "{not json" },
];

let db;
const saved = {};
beforeEach(() => {
  authHelper.resetLockouts();
  identityAccessStore._reset();
  Object.assign(saved, { clockRecord: queries.clockRecord, refundActions: queries.refundActions, forList: identity.forList, check: laravel.checkEmailPassword, query: sequelize.query });
  queries.clockRecord = async (id) => (id === 47062 ? { id: 47062, booking_id: "50047062", user_id: 700, space_id: 565, space_owner_id: 501 } : null);
  queries.refundActions = async () => ROWS;
  identity.forList = async () => ({ ok: false, reason: "locked" });
  db = fakeDb.install({
    Roll: ROLES,
    ModuleAction: ACTIONS,
    RollAction: [{ roll_id: 7, action_id: 300 }, { roll_id: 8, action_id: 301 }],
    User: [person(1, 1), person(3, 7), person(4, 8)],
  });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  Object.assign(queries, { clockRecord: saved.clockRecord, refundActions: saved.refundActions });
  identity.forList = saved.forList;
  laravel.checkEmailPassword = saved.check;
  sequelize.query = saved.query;
});

const as = async (id, { withAccessCode = false } = {}) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  if (withAccessCode) unlockIdentityAccess(token);
  return { get: (url) => request(app).get(url).set("Authorization", `Bearer ${token}`) };
};

test("rights: signed out 401; no booking right 403; a booking reader may read it; a bad id 400; no booking 404", async () => {
  assert.equal((await request(app).get("/api/bookings/47062/refund-history")).status, 401);
  assert.equal((await (await as(4)).get("/api/bookings/47062/refund-history")).status, 403);
  const reader = await as(3);
  assert.equal((await reader.get("/api/bookings/47062/refund-history")).status, 200);
  assert.equal((await reader.get("/api/bookings/abc/refund-history")).status, 400);
  const none = await reader.get("/api/bookings/1/refund-history");
  assert.equal(none.status, 404);
  assert.equal(none.body.message, "That booking does not exist.");
});

test("every money action, newest first: what it was, when, who, why and what moved on each account", async () => {
  const res = await (await as(1)).get("/api/bookings/47062/refund-history");
  assert.equal(res.status, 200);
  assert.equal(res.body.success, "1");
  assert.equal(res.body.type, "booking_refund_history");
  const rows = res.body.data.rows;
  assert.deepEqual(rows.map((r) => r.id), [907, 906, 904, 903, 902, 900, 899, 898], "the cancel without money and the old cancel's own sent note are left out");
  assert.deepEqual(rows.map((r) => r.label), [
    "Refund closed without paying", "Refund marked as sent", "Host credited", "Credit taken back",
    "Cancelled with settlement", "Refund recorded", "Cancelled and refunded", "Refund recorded",
  ]);
  const [closed, sent, hostCredit, reversed, cancelled, recorded, oldCancel, unreadable] = rows;
  assert.equal(closed.at, "2026-12-18T14:00:00.000Z", "03:00 UTC is 2 pm in Sydney, shown as the Sydney clock");
  assert.equal(closed.by, "F1 L***", "the masked copy kept on the row until the access code");
  assert.equal(closed.reason, "Guest said keep it");
  assert.equal(closed.closed_cents, 2000);
  assert.deepEqual(closed.moves, []);
  assert.deepEqual(sent.sent, { amount_cents: 2000, method_label: "Bank transfer", reference: "EFT-1" });
  assert.deepEqual(hostCredit.moves, [{ account: "host", direction: "credit", amount_cents: 1800 }]);
  assert.equal(hostCredit.reason, "Gate was locked");
  assert.equal(hostCredit.by, "F3 L***");
  assert.deepEqual(reversed.moves, [{ account: "guest", direction: "debit", amount_cents: 500 }]);
  assert.equal(reversed.by, "", "no name was kept on this row and none is read before the access code");
  assert.equal(cancelled.side, "guest");
  assert.deepEqual(cancelled.moves, [
    { account: "guest", direction: "credit", amount_cents: 2000 },
    { account: "host", direction: "debit", amount_cents: 1600 },
    { account: "gift_card", direction: "credit", amount_cents: 300 },
  ]);
  assert.equal(recorded.reason, "Host's yard flooded", "stored text is shown as text");
  assert.deepEqual(recorded.moves, [
    { account: "guest", direction: "credit", amount_cents: 2000 },
    { account: "host", direction: "debit", amount_cents: 1600 },
    { account: "gift_card", direction: "credit", amount_cents: 300 },
  ]);
  assert.deepEqual(oldCancel.moves, [
    { account: "guest", direction: "credit", amount_cents: 1500 },
    { account: "host", direction: "debit", amount_cents: 1200 },
  ]);
  assert.deepEqual(unreadable.moves, [], "an unreadable note still shows that a refund was recorded");
  assert.equal(unreadable.reason, "");
  assert.equal(res.body.data.truncated, false);
  assert.equal(res.body.data.identity_revealed, false);
});

test("after the access code, the admins are named in full", async () => {
  identity.forList = async (ids) => ({ ok: true, pending: new Set(), byId: new Map(ids.map((id) => [Number(id), { lastname: id === 1 ? "Nguyen" : "Ali" }])) });
  const admin = await as(1, { withAccessCode: true });
  /* Only the first names are read here; any other SQL would be a mistake, so it fails loudly. */
  sequelize.query = async (sql, options) => {
    if (!/FROM dtm_user WHERE id IN/.test(sql)) throw new Error("unexpected SQL: " + sql);
    return [options.replacements.ids.map((id) => ({ id, firstname: id === 1 ? "Mia" : "Sam" }))];
  };
  const res = await admin.get("/api/bookings/47062/refund-history");
  assert.equal(res.status, 200);
  const byId = Object.fromEntries(res.body.data.rows.map((r) => [r.id, r.by]));
  assert.equal(byId[907], "Mia Nguyen");
  assert.equal(byId[904], "Sam Ali");
  assert.equal(byId[903], "Mia Nguyen", "a row that kept no name is named from its admin id");
  assert.equal(res.body.data.identity_revealed, true);
  assert.equal(res.body.data.identity_pending, 0);
});

test("bounded: at most 50 actions, and the answer says when there were more", async () => {
  queries.refundActions = async () => Array.from({ length: 51 }, (_, i) => ({ ...ROWS[7], row_id: String(2000 - i) }));
  const res = await (await as(1)).get("/api/bookings/47062/refund-history");
  assert.equal(res.body.data.rows.length, 50);
  assert.equal(res.body.data.truncated, true);
});

test("the read: one booking's admin money rows only, newest first, one more than a page, under the time limit", async () => {
  let asked;
  sequelize.query = async (sql, options) => ((asked = { sql, replacements: options.replacements }), [[]]);
  queries.refundActions = saved.refundActions;
  assert.deepEqual(await queries.refundActions(47062), []);
  assert.match(asked.sql, /MAX_EXECUTION_TIME/);
  assert.match(asked.sql, /FROM dtm_booking_logs WHERE booking_id = :id AND actor_role = 'system' AND action IN \(:actions\) ORDER BY id DESC LIMIT :limit/);
  assert.deepEqual(asked.replacements, {
    id: 47062, limit: 51,
    actions: ["REFUND_RECORDED", "CANCELLED", "CANCEL", "CREDIT_REVERSED", "HOST_CREDITED", "REFUND_SENT", "REFUND_CLOSED"],
  });
});
