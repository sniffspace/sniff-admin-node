// Customers part 2 QC: bulk actions, CSV export, the messages a person was
// sent, and deletion (grace / now / restore). SQL, the Laravel store and the
// Laravel service are stubbed; nothing here can reach a person - deletion and
// restore only write rows and mirror a flag, and no route in this module sends.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const { queries } = require("../src/modules/customers/customers.queries");
const { identity } = require("../src/services/identity.service");
const { csvCell } = require("../src/modules/customers/customers.helper");
const fakeDb = require("./_fake-db");
const { unlock: unlockIdentityAccess } = require("./_identity-access");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 7, name: "Operator", access_level: "admin", access_type: "selected" },
];
const ACTIONS = [
  { id: 120, module_key: "mod_user", action: "customer_list" },
  { id: 256, module_key: "mod_user", action: "customer_view" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });

const base = (id, extra = {}) => ({
  id,
  firstname: `Cust${id}`,
  lastname: "M****",
  email: "ma***@x.com",
  mobile: "04****",
  /* The masked copies, under the names the real query gives them (u.email AS masked_email ...). */
  masked_lastname: "M****",
  masked_email: "ma***@x.com",
  masked_mobile: "04****",
  state: "NSW",
  account_type: "dog",
  user_type: "2",
  sso: "0",
  active: "1",
  is_deleted: "0",
  deletion_permanent_at: null,
  deletion_purged_at: null,
  mobileverification: "1",
  emailverification: "1",
  idverification: "1",
  isgreenidverified: "1",
  is_2fa_enable: "0",
  profile_completed: 1,
  newsletter_subscribe: 1,
  created_date: "2026-09-02 10:00:00",
  last_login_time: null,
  suburb: "Bondi",
  postcode: "2026",
  business_name: "",
  abn: "",
  access_level: "front",
  ...extra,
});

let db;
let calls;
let people;
let blockers;
let lookup;
let mirrorOk;
const saved = {};
const STUBBED = ["one", "counts", "updateFlags", "activeBookings", "walletBalanceCents", "graceDays", "scheduleDeletion", "deleteNow", "restore", "emails", "sms", "cronMarkers", "count", "exportChunk"];

beforeEach(() => {
  authHelper.resetLockouts();
  calls = [];
  mirrorOk = true;
  people = { 501: base(501), 502: base(502, { active: "0" }), 503: base(503, { idverification: "0" }) };
  blockers = { bookings: [], walletCents: 0 };
  lookup = async (ids) => ({ ok: true, byId: new Map(ids.map((i) => [Number(i), { email: `real${i}@example.com`, lastname: `Real${i}`, mobile: `04000000${String(i).slice(-2)}`, gender: "", unreadable: false }])) });
  for (const k of STUBBED) saved[k] = queries[k];
  Object.assign(saved, { lookup: identity.lookup, available: identity.available, mirror: laravel.updateUserStatus, check: laravel.checkEmailPassword });

  queries.one = async (id) => (id === 1 ? { ...base(1), access_level: "all" } : people[id] ? { ...people[id] } : null);
  queries.counts = async () => ({ dogs: { total: 2, active: 1 }, spaces: { total: 1, live: 0 }, bookings_as_guest: { upcoming: 0, cancelled: 0, completed: 4 }, bookings_as_host: { upcoming: 0, cancelled: 0, completed: 0 } });
  queries.updateFlags = async (id, fields) => {
    if (id === 666) throw new Error("connection lost");
    calls.push({ name: "updateFlags", id, fields });
    Object.assign(people[id], fields);
    return 1;
  };
  queries.activeBookings = async () => blockers.bookings;
  queries.walletBalanceCents = async () => blockers.walletCents;
  queries.graceDays = async () => 7;
  queries.scheduleDeletion = async (id, dates) => {
    calls.push({ name: "scheduleDeletion", id, ...dates });
    if (people[id].is_deleted === "1") return false;
    Object.assign(people[id], { is_deleted: "1", deletion_permanent_at: dates.permanentAt });
    return true;
  };
  queries.deleteNow = async (id, permanentAt) => {
    calls.push({ name: "deleteNow", id, permanentAt });
    people[id].deletion_permanent_at = permanentAt;
    return true;
  };
  queries.restore = async (id) => {
    calls.push({ name: "restore", id });
    Object.assign(people[id], { is_deleted: "0", deletion_permanent_at: null });
    return true;
  };
  identity.lookup = (ids) => lookup(ids);
  identity.available = () => true;
  laravel.updateUserStatus = async (id, fields) => {
    calls.push({ name: "mirror", id, fields });
    return mirrorOk ? { ok: true } : { ok: false, reason: "unreachable" };
  };
  db = fakeDb.install({ Roll: ROLES, ModuleAction: ACTIONS, RollAction: [{ roll_id: 7, action_id: 120 }, { roll_id: 7, action_id: 256 }], User: [person(1, 1), person(3, 7)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  for (const k of STUBBED) queries[k] = saved[k];
  identity.lookup = saved.lookup;
  identity.available = saved.available;
  laravel.updateUserStatus = saved.mirror;
  laravel.checkEmailPassword = saved.check;
  delete process.env.ADMIN_EXPORT_MAX_ROWS;
  delete process.env.ADMIN_EXPORT_CHUNK;
});

/* CHANGE-2820 - a real-details export needs an access code; `as()` has entered one. */
const as = async (id, { withAccessCode = true } = {}) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  if (withAccessCode) unlockIdentityAccess(token);
  return {
    get: (url) => request(app).get(url).set("Authorization", `Bearer ${token}`),
    post: (url, body) => request(app).post(url).set("Authorization", `Bearer ${token}`).send(body),
  };
};
const logs = (type) => db.tables.ActivityLog.filter((r) => r.log_type === type);

/* ===================== permissions ===================== */

test("a view-only role cannot bulk-edit, export, delete or restore; it can read the messages", async () => {
  const operator = await as(3);
  queries.emails = async () => [];
  assert.equal((await operator.post("/api/customers/bulk", { action: "activate", ids: [502] })).status, 403);
  assert.equal((await operator.get("/api/customers/export.csv")).status, 403);
  assert.equal((await operator.get("/api/customers/501/deletion")).status, 403);
  assert.equal((await operator.post("/api/customers/501/delete", { mode: "grace", confirm: "DELETE" })).status, 403);
  assert.equal((await operator.post("/api/customers/501/restore", {})).status, 403);
  assert.equal((await operator.get("/api/customers/501/messages")).status, 200);
  assert.equal(calls.length, 0, "nothing was written");
});

/* ===================== bulk ===================== */

test("bulk: each chosen customer in turn; already-done and failures are reported, never stop the rest", async () => {
  const admin = await as(1);
  const res = await admin.post("/api/customers/bulk", { action: "activate", ids: [501, 502, 999] });
  assert.equal(res.status, 200);
  assert.equal(res.body.message, "1 activated, 1 already active, 1 not changed.");
  assert.deepEqual(
    res.body.data.results.map((r) => [r.id, r.ok, r.message]),
    [
      [501, false, "already active"],
      [502, true, "activated"],
      [999, false, "That customer does not exist."],
    ],
  );
  assert.deepEqual(calls.map((c) => [c.name, c.id]), [["updateFlags", 502]]);
  assert.equal(logs("Customer updated").length, 1, "one log row per real change");
});

test("bulk: a database error on one person is caught and the rest still run; Verify all does not exist", async () => {
  const admin = await as(1);
  people[666] = base(666);
  const res = await admin.post("/api/customers/bulk", { action: "deactivate", ids: [666, 501] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.results.map((r) => [r.id, r.ok, r.message]), [
    [666, false, "Could not be saved. Try again."],
    [501, true, "deactivated"],
  ]);
  assert.equal(res.body.message, "1 deactivated, 1 not changed.");
  const v = await admin.post("/api/customers/bulk", { action: "verify_all", ids: [503] });
  assert.equal(v.status, 400);
  assert.match(v.body.message, /activate or deactivate/);
});

test("bulk: every bad request is refused before anything is written", async () => {
  const admin = await as(1);
  const tooMany = Array.from({ length: 101 }, (_, i) => i + 1);
  const cases = [
    [{ action: "delete", ids: [501] }, /Choose an action/],
    [{ action: "verify_all", ids: [501] }, /Choose an action: activate or deactivate/],
    [{ ids: [501] }, /Choose an action/],
    [{ action: "activate", ids: [] }, /Select at least one/],
    [{ action: "activate" }, /Select at least one/],
    [{ action: "activate", ids: tooMany }, /up to 100/],
    [{ action: "activate", ids: [501, 501] }, /selected twice/],
    [{ action: "activate", ids: [1.5] }, /whole number/],
    [{ action: "activate", ids: ["abc"] }, /whole number/],
    [{ action: "activate", ids: [0] }, /whole number/],
  ];
  for (const [body, message] of cases) {
    const res = await admin.post("/api/customers/bulk", body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.body.message, message, JSON.stringify(body));
  }
  const exactly100 = await admin.post("/api/customers/bulk", { action: "activate", ids: Array.from({ length: 100 }, (_, i) => 10000 + i) });
  assert.equal(exactly100.status, 200, "100 is allowed");
  assert.equal(calls.length, 0);
});

/* ===================== messages ===================== */

test("messages: emails newest first, times turned from UTC into Sydney time, failures carry the reason", async () => {
  const admin = await as(1);
  queries.emails = async (id, before, limit) => {
    calls.push({ name: "emails", id, before, limit });
    return [
      { id: 692, subject: "Sniffspace New Booking #50033", email_type: "email_1792730193526_889fab51", status: "sent", error_message: null, at: new Date("2026-10-23T04:36:38Z") },
      { id: 600, subject: "Space reminder", email_type: "space_complete_reminder_1015", status: "failed", error_message: "Mailbox full", at: new Date("2026-07-01T02:00:00Z") },
    ];
  };
  const res = await admin.get("/api/customers/501/messages");
  assert.equal(res.status, 200);
  assert.deepEqual(calls.at(-1), { name: "emails", id: 501, before: null, limit: 26 });
  const [a, b] = res.body.data.rows;
  assert.equal(a.at, "2026-10-23T15:36:38.000Z", "AEDT (+11) in late October");
  assert.equal(b.at, "2026-07-01T12:00:00.000Z", "AEST (+10) in July");
  assert.equal(a.detail, "", "a random id says nothing, so nothing is shown");
  assert.equal(b.detail, "Space complete reminder");
  assert.equal(b.status, "failed");
  assert.equal(b.error, "Mailbox full");
  assert.equal(res.body.data.next_before, null);
});

test("messages: the old site's cron reminders are named, the host's copy of a booking reminder is marked, Sydney times kept", async () => {
  const admin = await as(1);
  queries.cronMarkers = async (id, types, before, limit) => {
    calls.push({ name: "cron", id, types, before, limit });
    return [
      { id: 900, type: 8, book_id: 50033, at: "2026-10-08 15:00:05", side: "host" },
      { id: 800, type: 2, book_id: 0, at: "2026-10-06 17:20:02", side: "user" },
      { id: 700, type: 99, book_id: 0, at: "2025-01-01 09:00:00", side: "user" },
    ];
  };
  const res = await admin.get("/api/customers/501/messages?channel=cron");
  assert.equal(res.status, 200);
  const call = calls.find((c) => c.name === "cron");
  assert.ok(call.types.includes(8) && call.types.includes(42) && !call.types.includes(12), "only the known types (the index needs them)");
  const [a, b, c] = res.body.data.rows;
  assert.equal(a.title, "Booking reminder - 24 hours before");
  assert.match(a.detail, /as the host/);
  assert.match(a.detail, /booking 50033/);
  assert.equal(a.at, "2026-10-08T15:00:05.000Z", "stored Sydney time, not shifted");
  assert.equal(b.title, "Profile done - add your dog");
  assert.equal(c.title, "Reminder (type 99)");
});

test("messages: paging by marker (26 read -> 25 shown + next marker), text messages, and bad input", async () => {
  const admin = await as(1);
  queries.sms = async (id, before) => {
    calls.push({ name: "sms", before });
    return Array.from({ length: 26 }, (_, i) => ({ id: 1000 - i, message: "Your booking...", sms_type: "booking_completion", status: "sent", at: new Date("2026-10-05T02:12:10Z") }));
  };
  const res = await admin.get("/api/customers/501/messages?channel=sms&before=1001");
  assert.equal(res.body.data.rows.length, 25);
  assert.equal(res.body.data.next_before, 976);
  assert.equal(res.body.data.rows[0].title, "Booking completion");
  assert.equal(calls.at(-1).before, 1001);
  assert.equal((await admin.get("/api/customers/501/messages?channel=push")).status, 400);
  assert.equal((await admin.get("/api/customers/501/messages?before=abc")).status, 400);
  assert.equal((await admin.get("/api/customers/501/messages?before=-5")).status, 400);
  assert.equal((await admin.get("/api/customers/999/messages")).status, 404);
  assert.equal((await admin.get("/api/customers/1/messages")).status, 404, "an admin account is not a customer");
});

/* ===================== export ===================== */

const parse = (text) =>
  text
    .replace(/^﻿/, "")
    .trim()
    .split("\r\n")
    .map((line) => line.slice(1, -1).split('","'));

test("export: the filters reach the count and every chunk; MASKED details even after the access code (as in myAdmin), keyset paging, Sydney times, a log row", async () => {
  const admin = await as(1);
  process.env.ADMIN_EXPORT_CHUNK = "2";
  const all = [base(503, { firstname: "=HYPERLINK(1)" }), base(502), base(501)];
  queries.count = async (filters) => {
    calls.push({ name: "count", filters });
    return 3;
  };
  queries.exportChunk = async (filters, opts) => {
    calls.push({ name: "chunk", filters, ...opts });
    const from = opts.afterId ? all.findIndex((r) => r.id === opts.afterId) + 1 : 0;
    return all.slice(from, from + opts.limit);
  };
  lookup = async () => {
    throw new Error("an export never reads real details (owner, 26 Nov 2026)");
  };
  const res = await admin.get("/api/customers/export.csv?status=active&account_type=dog&joined_from=2026-01-01");
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /text\/csv/);
  assert.match(res.headers["content-disposition"], /attachment; filename="sniffspace-customers-\d{4}-\d{2}-\d{2}\.csv"/);
  assert.equal(res.text.charCodeAt(0), 0xfeff, "BOM so Excel reads the accents");
  const rows = parse(res.text);
  assert.equal(rows[0][0], "ID");
  assert.equal(rows.length, 4, "header + 3");
  assert.deepEqual(rows.slice(1).map((r) => r[0]), ["503", "502", "501"]);
  assert.equal(rows[1][1], "'=HYPERLINK(1)", "a formula is defused");
  assert.match(rows[3][3], /\*/, "the masked email the main table holds");
  assert.doesNotMatch(res.text, /real\d+@example\.com|Real\d{3}/, "never a real value");
  assert.equal(rows[3][21], "2026-09-02 10:00:00");
  const chunks = calls.filter((c) => c.name === "chunk");
  assert.deepEqual(chunks.map((c) => c.afterId), [null, 502], "keyset continues after the last id");
  assert.equal(chunks[0].ascending, false);
  const f = calls.find((c) => c.name === "count").filters;
  assert.equal(f.status, "active");
  assert.deepEqual(f.account_type, ["dog"]);
  assert.equal(f.joined_from, "2026-01-01");
  const [logRow] = logs("Customers exported");
  assert.match(logRow.description, /3 of 3 rows/);
  assert.match(logRow.description, /masked/i);
});

test("export: refused before any file - too many rows, nothing matches, bad filter", async () => {
  const admin = await as(1);
  process.env.ADMIN_EXPORT_MAX_ROWS = "1000";
  queries.exportChunk = async () => {
    throw new Error("must not run");
  };
  queries.count = async () => 1001;
  let res = await admin.get("/api/customers/export.csv");
  assert.equal(res.status, 400);
  assert.match(res.body.message, /1,001 customers match\. An export can hold up to 1,000/);
  queries.count = async () => 1000;
  queries.exportChunk = async () => [];
  res = await admin.get("/api/customers/export.csv");
  assert.equal(res.status, 200, "exactly the limit is allowed");
  queries.count = async () => 0;
  res = await admin.get("/api/customers/export.csv");
  assert.equal(res.status, 404);
  assert.match(res.body.message, /nothing to export/);
  res = await admin.get("/api/customers/export.csv?status=gone");
  assert.equal(res.status, 400);
  assert.equal(logs("Customers exported").length, 1, "only the one export that ran is logged");
});

test("export: never asks the sign-in store, so a store that is down or not set up changes nothing (masked, as in myAdmin)", async () => {
  const admin = await as(1);
  process.env.ADMIN_EXPORT_CHUNK = "1";
  queries.count = async () => 2;
  /* Keyset pages like the database gives them: 502, then 501, then nothing. */
  queries.exportChunk = async (filters, { afterId }) => (afterId === 502 ? [base(501)] : afterId ? [] : [base(502)]);
  lookup = async () => ({ ok: false, reason: "unreachable" });
  identity.available = () => false;
  try {
    const res = await admin.get("/api/customers/export.csv?sort=id&order=asc");
    assert.equal(res.status, 200);
    const rows = parse(res.text);
    assert.equal(rows.length, 3, "header + both rows");
    assert.doesNotMatch(res.text, /Export stopped/);
    assert.match(logs("Customers exported")[0].description, /2 of 2 rows/);
  } finally {
    identity.available = () => true;
  }
});

test("csvCell: quotes, doubled quotes and formula prefixes", () => {
  assert.equal(csvCell('He said "hi"'), '"He said ""hi"""');
  assert.equal(csvCell("+61400"), `"'+61400"`);
  assert.equal(csvCell("-1"), `"'-1"`);
  assert.equal(csvCell("@cmd"), `"'@cmd"`);
  assert.equal(csvCell(null), '""');
  assert.equal(csvCell(42), '"42"');
});

/* ===================== deletion ===================== */

test("deletion preview: grace days, what goes, and no blockers", async () => {
  const admin = await as(1);
  const res = await admin.get("/api/customers/501/deletion");
  assert.equal(res.status, 200);
  assert.equal(res.body.data.state, "active");
  assert.equal(res.body.data.grace_days, 7);
  assert.equal(res.body.data.can_delete, true);
  assert.deepEqual(res.body.data.will_remove, { dogs: 2, spaces: 1 });
  assert.equal((await admin.get("/api/customers/999/deletion")).status, 404);
  assert.equal((await admin.get("/api/customers/1/deletion")).status, 404);
});

test("delete with grace: marked deleted, signed out, removal in 7 days, Laravel told, logged - nothing sent", async () => {
  const admin = await as(1);
  const before = Date.now();
  const res = await admin.post("/api/customers/501/delete", { mode: "grace", confirm: "DELETE" });
  assert.equal(res.status, 200);
  assert.match(res.body.message, /can be restored until \d{4}-\d{2}-\d{2}/);
  const s = calls.find((c) => c.name === "scheduleDeletion");
  const days = (s.permanentAt - s.requestedAt) / 86400000;
  assert.equal(days, 7);
  assert.ok(s.requestedAt.getTime() >= before);
  assert.deepEqual(calls.find((c) => c.name === "mirror"), { name: "mirror", id: 501, fields: { is_deleted: "1" } });
  const [logRow] = logs("Customer deleted");
  assert.match(logRow.description, /Customer 501 \(Cust501\) deleted - permanent removal on/);
  assert.equal(JSON.parse(logRow.save_new_data).mode, "grace");
});

test("delete now: due for removal at once; on an already-deleted account it brings the date forward", async () => {
  const admin = await as(1);
  let res = await admin.post("/api/customers/501/delete", { mode: "now", confirm: "DELETE" });
  assert.equal(res.status, 200);
  assert.match(res.body.message, /next clean-up run/);
  const s = calls.find((c) => c.name === "scheduleDeletion");
  assert.ok(Math.abs(s.permanentAt - s.requestedAt) < 5);
  people[502].is_deleted = "1";
  people[502].deletion_permanent_at = new Date(Date.now() + 5 * 86400000);
  res = await admin.post("/api/customers/502/delete", { mode: "now", confirm: "DELETE" });
  assert.equal(res.status, 200);
  assert.ok(calls.some((c) => c.name === "deleteNow" && c.id === 502));
  res = await admin.post("/api/customers/502/delete", { mode: "grace", confirm: "DELETE" });
  assert.equal(res.status, 409);
  assert.match(res.body.message, /already deleted and will be removed for good on/);
});

test("delete is refused with the reason: upcoming bookings (guest or host), unpaid wallet, already removed, raced", async () => {
  const admin = await as(1);
  blockers.bookings = [{ booking_id: 50033, booking_date: "2026-11-02", checkin_time: "09:00", space_name: "Big Yard", user_id: 77, space_owner_id: 501, user_name: "Alex", space_owner_name: "Cust501" }];
  let res = await admin.post("/api/customers/501/delete", { mode: "grace", confirm: "DELETE" });
  assert.equal(res.status, 409);
  assert.equal(res.body.type, "active_bookings");
  assert.match(res.body.message, /1 upcoming booking\. Cancel it/);
  assert.equal(res.body.data.bookings[0].role, "host");
  const preview = await admin.get("/api/customers/501/deletion");
  assert.equal(preview.body.data.can_delete, false);
  blockers.bookings = [];
  blockers.walletCents = 12550;
  res = await admin.post("/api/customers/501/delete", { mode: "now", confirm: "DELETE" });
  assert.equal(res.status, 409);
  assert.match(res.body.message, /unpaid wallet balance of \$125\.50/);
  blockers.walletCents = 0;
  people[503].deletion_purged_at = new Date();
  people[503].is_deleted = "1";
  res = await admin.post("/api/customers/503/delete", { mode: "now", confirm: "DELETE" });
  assert.equal(res.status, 409);
  assert.match(res.body.message, /already been removed for good/);
  queries.scheduleDeletion = async () => false;
  res = await admin.post("/api/customers/501/delete", { mode: "grace", confirm: "DELETE" });
  assert.equal(res.status, 409);
  assert.match(res.body.message, /changed while you were looking/);
  assert.equal(calls.some((c) => c.name === "mirror"), false, "Laravel is told only after a real change");
  assert.equal(logs("Customer deleted").length, 0);
});

test("delete needs the typed confirmation and a known mode", async () => {
  const admin = await as(1);
  for (const body of [{ mode: "grace" }, { mode: "grace", confirm: "delete" }, { mode: "grace", confirm: "DELET" }, { confirm: "DELETE" }, { mode: "forever", confirm: "DELETE" }]) {
    const res = await admin.post("/api/customers/501/delete", body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const ok = await admin.post("/api/customers/501/delete", { mode: "grace", confirm: "  DELETE " });
  assert.equal(ok.status, 200, "surrounding spaces are forgiven");
  assert.equal((await admin.post("/api/customers/1/delete", { mode: "now", confirm: "DELETE" })).status, 404, "an admin account cannot be deleted here");
});

test("Laravel not answering never undoes the deletion", async () => {
  const admin = await as(1);
  mirrorOk = false;
  const res = await admin.post("/api/customers/501/delete", { mode: "grace", confirm: "DELETE" });
  assert.equal(res.status, 200);
  assert.equal(people[501].is_deleted, "1");
});

test("restore: only a deleted, not yet removed account; Laravel told; logged", async () => {
  const admin = await as(1);
  let res = await admin.post("/api/customers/501/restore", {});
  assert.equal(res.status, 409);
  assert.match(res.body.message, /not deleted/);
  people[501].is_deleted = "1";
  res = await admin.post("/api/customers/501/restore", {});
  assert.equal(res.status, 200);
  assert.match(res.body.message, /restored/);
  assert.deepEqual(calls.find((c) => c.name === "mirror").fields, { is_deleted: "0" });
  assert.equal(logs("Customer restored").length, 1);
  people[502].is_deleted = "1";
  people[502].deletion_purged_at = new Date();
  res = await admin.post("/api/customers/502/restore", {});
  assert.equal(res.status, 409);
  assert.match(res.body.message, /cannot be restored/);
});
