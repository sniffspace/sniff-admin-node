// Owner, 4 Dec 2026: "Real details are shown - outside too, real data in place of ***, in the filters too, everywhere
// until it expires". The lists, pickers and logs not covered by identity-lists-everywhere-qc: before the code nothing
// is read and every name is the masked copy; after it the people read show in full, a person still being read keeps
// the masked copy and is counted in identity_pending (the screen asks again), and a sign-in service that cannot be
// read leaves the copies with a plain notice. Names copied into rows when they were written (dtm_log, a space's
// history, a refund record, a booking) are masked copies too, and are rebuilt from dtm_user's first name and the real
// surname. SQL and the sign-in service are stubbed; NODE_ENV=test (tests/_setup.js) blocks the network and every send.
const { test } = require("node:test");
const assert = require("node:assert/strict");

const { sequelize } = require("../src/bootstrap/database");
const { identity } = require("../src/services/identity.service");
const { firstNamesOf, nameFor } = require("../src/helpers/stored-names.helper");

/**
 * A sign-in service answer for a list: these people read, those still being read.
 *
 * @param {Object<number, object>} read - id -> the real details read.
 * @param {number[]} [pending=[]] - The people still being read.
 * @returns {Function} A stand-in for identity.forList that records what it was asked.
 */
const listRead = (read, pending = []) => {
  const fn = async (ids) => {
    fn.asked.push(ids.map(Number));
    return { ok: true, byId: new Map(Object.entries(read).map(([id, real]) => [Number(id), real])), pending: new Set(pending) };
  };
  fn.asked = [];
  return fn;
};

/**
 * A stand-in for sequelize.query that answers by the first rule whose text the SQL contains, and fails on anything else.
 *
 * @param {Array<[string, unknown]>} rules - [text in the SQL, what to answer].
 * @param {object[]} [seen] - Collects { sql, replacements } for each call.
 * @returns {Function} The stand-in.
 */
const sqlBy = (rules, seen = []) => async (sql, options = {}) => {
  const text = String(sql).replace(/\s+/g, " ");
  seen.push({ sql: text, replacements: options.replacements || {} });
  const rule = rules.find(([part]) => text.includes(part));
  if (!rule) throw new Error(`unexpected SQL in the test: ${text.slice(0, 120)}`);
  return typeof rule[1] === "function" ? rule[1](text, options) : rule[1];
};

test("a stored name: the copy before the code, still being read, or unknown; first name and real surname once read", async (t) => {
  const lookup = { ok: true, byId: new Map([[700, { lastname: "Evans" }], [702, { lastname: "Lee" }]]), pending: new Set([701]) };
  const firstNames = new Map([[700, "Donna"], [701, "Ubed"]]);
  const name = (id, stored, revealed = true, l = lookup) => nameFor({ id, stored, revealed, lookup: l, firstNames });
  assert.equal(name(700, " Donna E**** ", false), "Donna E****", "before the code: the copy, trimmed");
  assert.equal(name(700, "Donna E****"), "Donna Evans");
  assert.equal(name(701, "Ubed N**"), "Ubed N**", "still being read");
  assert.equal(name(702, "Kim L**"), "Kim L**", "gone from dtm_user: the copy, never a surname alone");
  assert.equal(name(703, "Pat P**"), "Pat P**", "unknown to the sign-in service");
  assert.equal(name(null, "System"), "System", "nobody behind the row");
  assert.equal(name(700, "Donna E****", true, { ok: false, reason: "timeout" }), "Donna E****", "the service could not be read");

  const seen = [];
  t.mock.method(sequelize, "query", sqlBy([["FROM dtm_user WHERE id IN", [[{ id: 700, firstname: " Donna " }], []]]], seen));
  assert.deepEqual([...(await firstNamesOf([700, "700", 0, null, -3, 1.5]))], [[700, "Donna"]]);
  assert.deepEqual(seen.map((s) => s.replacements.ids), [[700]], "one read by primary key, repeats and blanks dropped");
  assert.deepEqual([...(await firstNamesOf([]))], []);
  assert.equal(seen.length, 1, "nobody to name: no read");
});

test("space logs: who wrote each entry is the masked copy before the code, the real name after it", async (t) => {
  const spaceLogs = require("../src/modules/spaces/spaces.logs");
  const entry = (id, userId, name, type) => ({ id, user_id: userId, user_name: name, user_type: type, log_type: "space edit", description: "Edited", space_name: "Big Yard", job_id: 1099, changes_in_column: "", created_date: "2026-11-02 10:00:00", device: "" });
  const rows = [entry(9003, 700, "Donna E****", "Host"), entry(9002, 501, "Sarah O****", "Admin"), entry(9001, 0, "System", "")];
  const seen = [];
  t.mock.method(sequelize, "query", sqlBy([["FROM dtm_log", [rows, []]], ["FROM dtm_spaces", [[{ id: 565, space_id: 1099 }], []]], ["FROM dtm_user WHERE id IN", [[{ id: 700, firstname: "Donna" }, { id: 501, firstname: "Sarah" }], []]]], seen));
  const read = listRead({ 700: { lastname: "Evans" } }, [501]);
  t.mock.method(identity, "forList", read);
  const q = { page: 1, per_page: 25 };

  const before = (await spaceLogs.list(q, false)).data;
  assert.deepEqual(before.rows.map((r) => r.who.name), ["Donna E****", "Sarah O****", "System"]);
  assert.deepEqual([before.identity_revealed, before.identity_pending, before.notice], [false, 0, null]);
  assert.equal(read.asked.length, 0, "nothing is read before the code");
  assert.equal(seen.filter((s) => s.sql.includes("FROM dtm_user")).length, 0);

  const after = (await spaceLogs.list(q, true)).data;
  assert.deepEqual(after.rows.map((r) => r.who.name), ["Donna Evans", "Sarah O****", "System"], "the one still being read keeps the copy");
  assert.deepEqual([after.identity_revealed, after.identity_pending, after.notice], [true, 1, null]);
  assert.deepEqual(read.asked, [[700, 501]]);
  assert.equal(after.rows[0].who.id, 700);

  identity.forList.mock.mockImplementation(async () => ({ ok: false, reason: "timeout" }));
  const down = (await spaceLogs.list(q, true)).data;
  assert.deepEqual(down.rows.map((r) => r.who.name), ["Donna E****", "Sarah O****", "System"]);
  assert.equal(down.identity_pending, 0, "nothing to wait for");
  assert.match(down.notice, /could not be loaded/);
});

test("a space's history: the old site's entries and an admin's change name the person in full after the code", async (t) => {
  const history = require("../src/modules/spaces/spaces.history");
  const space = { id: 565, space_id: 1099, state: "NSW", latitude: -33.87, longitude: 151.21, hostUserTimeZone: null };
  const appRows = [
    { id: 2, user_id: 700, actor_role: "host", action: "UPDATE", summary: "Edited", changes: null, metadata: null, createdAt: "2026-11-02 00:00:00", firstname: "Donna", masked_lastname: "E****" },
    { id: 1, user_id: 700, actor_role: "system", action: "DEACTIVATE", summary: "Switched off", changes: null, metadata: JSON.stringify({ by: "admin", admin_id: 9, admin_name: "Rohit S****" }), createdAt: "2026-11-01 00:00:00", firstname: "Donna", masked_lastname: "E****" },
  ];
  const oldRows = [{ id: 77, user_id: 700, user_name: "Donna E****", user_type: "Host", log_type: "space edit", description: "Edited", created_date: "2026-01-02 10:00:00" }];
  t.mock.method(sequelize, "query", sqlBy([
    ["FROM dtm_spaces s LEFT JOIN dtm_user", [[space], []]],
    ["COUNT(*) AS n FROM dtm_space_logs", [[{ n: 2 }], []]],
    ["FROM dtm_space_logs l", [appRows, []]],
    ["FROM dtm_log", [oldRows, []]],
    ["FROM dtm_user WHERE id IN", (_sql, { replacements }) => [[{ id: 700, firstname: "Donna" }, { id: 9, firstname: "Rohit" }].filter((u) => replacements.ids.includes(u.id)), []]],
  ]));
  const read = listRead({ 700: { lastname: "Evans" }, 9: { lastname: "Sharma" } });
  t.mock.method(identity, "forList", read);

  const app = (revealed) => history.list(565, { source: "app", page: 1, per_page: 25 }, revealed);
  assert.deepEqual((await app(false)).data.rows.map((r) => r.who.name), ["Donna E****", "Rohit S****"]);
  assert.equal(read.asked.length, 0);
  const appAfter = (await app(true)).data;
  assert.deepEqual(appAfter.rows.map((r) => r.who.name), ["Donna Evans", "Rohit Sharma"], "the admin kept in the change's metadata too");
  assert.deepEqual(read.asked, [[700, 700, 9]]);
  assert.equal(appAfter.identity_pending, 0);

  const old = (revealed) => history.list(565, { source: "old_site", page: 1, per_page: 25 }, revealed);
  assert.deepEqual((await old(false)).data.rows.map((r) => r.who.name), ["Donna E****"]);
  const oldAfter = (await old(true)).data;
  assert.deepEqual(oldAfter.rows.map((r) => r.who.name), ["Donna Evans"]);
  assert.deepEqual([oldAfter.identity_revealed, oldAfter.identity_pending, oldAfter.notice], [true, 0, null]);
});

test("a customer's delete dialog names the other person on each blocking booking in full after the code", async (t) => {
  const { queries } = require("../src/modules/customers/customers.queries");
  const helper = require("../src/modules/customers/customers.helper");
  const booking = (code, guest, host, guestName, hostName) => ({ booking_id: code, booking_date: "2026-12-10", checkin_time: "09:00 am", space_name: "Big Yard", user_id: guest, space_owner_id: host, user_name: guestName, space_owner_name: hostName });
  t.mock.method(queries, "one", async () => ({ id: 501, access_level: "front", is_deleted: "0", deletion_permanent_at: null, deletion_purged_at: null }));
  t.mock.method(queries, "activeBookings", async () => [booking("50047062", 700, 501, "Donna E****", "Sarah O****"), booking("50047063", 501, 502, "Sarah O****", "Hank H****")]);
  t.mock.method(queries, "walletBalanceCents", async () => 0);
  t.mock.method(queries, "graceDays", async () => 30);
  t.mock.method(queries, "counts", async () => ({ dogs: { total: 1 }, spaces: { total: 1 } }));
  t.mock.method(sequelize, "query", sqlBy([["FROM dtm_user WHERE id IN", [[{ id: 700, firstname: "Donna" }, { id: 502, firstname: "Hank" }], []]]]));
  const read = listRead({ 700: { lastname: "Evans" } }, [502]);
  t.mock.method(identity, "forList", read);

  const before = (await helper.deletionPreview(501, false)).data;
  assert.deepEqual(before.blockers.bookings.map((b) => [b.role, b.other_party]), [["host", "Donna E****"], ["guest", "Hank H****"]]);
  assert.equal(before.identity_pending, 0);
  assert.equal(read.asked.length, 0);

  const after = (await helper.deletionPreview(501, true)).data;
  assert.deepEqual(after.blockers.bookings.map((b) => b.other_party), ["Donna Evans", "Hank H****"]);
  assert.deepEqual(read.asked, [[700, 502]], "the other person on each booking, never the customer");
  assert.equal(after.identity_pending, 1, "the dialog asks again for the one still being read");
  assert.equal(after.can_delete, false);
});

test("a cancelled booking's page names the admins on its refund in full after the code, outside the page's own read", async (t) => {
  const { queries } = require("../src/modules/bookings/bookings.queries");
  const refunds = require("../src/modules/bookings/bookings.refunds");
  const helper = require("../src/modules/bookings/bookings.helper");
  const BOOKING = {
    id: 47062, booking_id: "50047062", space_id: 565, space_name: "Big Yard", booking_date: "2026-02-15", checkin_time: "09:00 am", checkout_time: "11:00 am",
    booking_time_zone: "AEDT", booking_status: "3", user_id: 700, user_name: "Donna E****", space_owner_id: 501, space_owner_name: "Sarah O****",
    total_price: "21.00", service_fee: "1.00", discountamout: "0", paid_from_wallet: "21.00", payment_method: "3", booking_created_dt: "2026-02-10 01:00:00",
    cancel_by: "admin", cancel_userid: null, isinvitation: "0", ref_id: 0, ref_booking_id: 0, guest_firstname: "Donna", host_firstname: "Sarah", dogs: 1,
    guest_reviewed: 0, host_reviewed: 0, discount_type: "", discount_id: 0, discount_title: "", discount_rule_type: 0, sniffspace_fee: "4.00", dog_fee: "0",
    gst: "0", sub_total: "21.00", discount_liability: 0, paid_from_other: "0", transcation_id: "", completed_at: null, is_deleted: 0, space_exists: 565,
    space_address: "1 Park St", discount: "0",
  };
  for (const [k, v] of Object.entries({ one: async () => BOOKING, dogs: async () => [], log: async () => [], reschedules: async () => [], reviews: async () => [],
    wallet: async () => [], hostLedger: async () => [], linked: async () => [], invitations: async () => [], chat: async () => ({ messages: 0, last_at: null }),
    giftCards: async () => ({ cards: [], history: [] }) })) t.mock.method(queries, k, v);
  t.mock.method(refunds, "refundOf", async () => ({
    state: "sent", state_label: "Sent", amount_cents: 2100, cancelled_at: "2026-02-12 10:00:00", cancelled_by: { id: 9, name: "Rohit S****" }, side: "guest",
    sent: { method: "bank", method_label: "Bank transfer", reference: "", note: "", amount_cents: 2100, by: "Rohit S****", by_id: 9, at: "2026-02-13T00:00:00.000Z", at_cancel: false },
    closed: null,
  }));
  const pageReads = [];
  t.mock.method(identity, "lookup", async (ids) => {
    pageReads.push(ids.map(Number));
    return { ok: true, byId: new Map([[700, { lastname: "Evans", email: "donna@example.test" }], [501, { lastname: "OBrien", email: "sarah@example.test" }]]) };
  });
  const read = listRead({ 9: { lastname: "Sharma" } });
  t.mock.method(identity, "forList", read);
  t.mock.method(sequelize, "query", sqlBy([["FROM dtm_user WHERE id IN", [[{ id: 9, firstname: "Rohit" }], []]]]));

  const before = (await helper.getOne(BOOKING.id, false)).data;
  assert.deepEqual([before.refund.cancelled_by.name, before.refund.sent.by], ["Rohit S****", "Rohit S****"]);
  assert.deepEqual([read.asked.length, pageReads.length], [0, 0]);

  const after = (await helper.getOne(BOOKING.id, true)).data;
  assert.deepEqual([after.refund.cancelled_by.name, after.refund.sent.by], ["Rohit Sharma", "Rohit Sharma"]);
  assert.equal(after.refund.cancelled_by.id, 9);
  assert.deepEqual(read.asked, [[9, 9]], "the admins through the list's read");
  assert.equal(pageReads[0].includes(9), false, "never added to the page's own read (its cap is ten people)");
  assert.equal(after.identity_pending, 0);

  identity.forList.mock.mockImplementation(listRead({}, [9]));
  const pending = (await helper.getOne(BOOKING.id, true)).data;
  assert.equal(pending.refund.sent.by, "Rohit S****", "still being read: the copy for a moment");
  assert.equal(pending.identity_pending, 1);
});

test("space alerts list after the code: owners read show in full, one still being read keeps the masked copy", async (t) => {
  const alerts = require("../src/modules/space-alerts/space-alerts.helper");
  const alert = (id, userId, first, last, email) => ({ id, user_id: userId, alert_name: "Near work", alert_postcode: "2000", postcode_distance: "40", address: "2000", suburb: "Sydney", state: "NSW", firstname: first, lastname: last, email });
  t.mock.method(sequelize, "query", sqlBy([["COUNT(*) AS total", [[{ total: 2 }], []]], ["FROM dtm_space_alert", [[alert(7, 42, "Jo", "D***", "j***@e****.test"), alert(8, 43, "Kim", "K***", "k***@e****.test")], []]]]));
  const read = listRead({ 42: { lastname: "Doe", email: "jo@example.test" } }, [43]);
  t.mock.method(identity, "forList", read);
  const paging = { sort: "id", order: "desc", limit: 25, offset: 0, page: 1, perPage: 25 };

  const before = await alerts.list({}, paging, false);
  assert.deepEqual(before.rows.map((r) => [r.owner_name, r.identity]), [["Jo D***", "masked"], ["Kim K***", "masked"]]);
  assert.equal(read.asked.length, 0);

  const after = await alerts.list({}, paging, true);
  assert.deepEqual(after.rows.map((r) => [r.owner_name, r.owner_email, r.identity]), [["Jo Doe", "jo@example.test", "revealed"], ["Kim K***", "k***@e****.test", "pending"]]);
  assert.deepEqual([after.identity_revealed, after.identity_pending, after.notice], [true, 1, null]);
});

test("chat guest picker after the code: real surnames and emails for the people read", async (t) => {
  const chat = require("../src/modules/chat/chat.helper");
  t.mock.method(sequelize, "query", sqlBy([["COUNT(*) AS total", [[{ total: 2 }], []]], ["FROM dtm_user u", [[{ id: 44, firstname: "Kim", lastname: "K***", email: "k***@example.com" }, { id: 45, firstname: "Lee", lastname: "L***", email: "l***@example.com" }], []]]]));
  const read = listRead({ 44: { lastname: "Real", email: "kim@example.test" } }, [45]);
  t.mock.method(identity, "forList", read);

  const before = await chat.participantOptions("guests", { page: 1 }, false);
  assert.deepEqual(before.rows.map((r) => r.label), ["Kim K***", "Lee L***"]);
  assert.equal(read.asked.length, 0);

  const after = await chat.participantOptions("guests", { page: 1 }, true);
  assert.deepEqual(after.rows.map((r) => [r.label, r.detail]), [["Kim Real", "kim@example.test"], ["Lee L***", "l***@example.com"]]);
  assert.deepEqual([after.identity_revealed, after.identity_pending], [true, 1]);
});

test("the customers picker (every filter's search for a person) after the code: real details for the people read", async (t) => {
  const { forgetRolls } = require("../src/helpers/customer-rule.helper");
  const { options } = require("../src/modules/coupons/coupons.helper");
  forgetRolls();
  t.after(forgetRolls);
  t.mock.method(sequelize, "query", sqlBy([["FROM dtm_rolls", [[{ id: 4 }], []]], ["COUNT(*)", [[{ total: 2 }], []]], ["FROM dtm_user u", [[{ id: 57, firstname: "Test", lastname: "H***", email: "u***@example.test" }, { id: 58, firstname: "Pat", lastname: "P***", email: "p***@example.test" }], []]]]));
  const read = listRead({ 57: { lastname: "Host", email: "host@example.test" } }, [58]);
  t.mock.method(identity, "forList", read);

  const before = await options("customers", { page: 1 }, false);
  assert.deepEqual(before.rows, [{ id: 57, label: "Test H***", detail: "u***@example.test" }, { id: 58, label: "Pat P***", detail: "p***@example.test" }]);
  assert.equal(read.asked.length, 0);

  const after = await options("customers", { page: 1 }, true);
  assert.deepEqual(after.rows, [{ id: 57, label: "Test Host", detail: "host@example.test" }, { id: 58, label: "Pat P***", detail: "p***@example.test" }]);
  assert.deepEqual([after.identity_revealed, after.identity_pending, after.notice], [true, 1, null]);
});

test("a space calendar's booking list after the code: guests read show their real surname", async (t) => {
  const bookings = require("../src/modules/spaces/calendar/calendar.bookings");
  const row = (id, userId, first, last) => ({ id, booking_id: `5000000${id}`, booking_date: "2026-12-10", checkin_time: "09:00 am", checkout_time: "10:00 am", booking_status: "1", user_id: userId, guest_firstname: first, guest_masked_lastname: last });
  t.mock.method(sequelize, "query", sqlBy([
    ["FROM dtm_spaces WHERE id", [[{ id: 565, state: "NSW", latitude: -33.87, longitude: 151.21, is_deleted: null }], []]],
    ["COUNT(*) AS n", [[{ n: 2 }], []]],
    ["SUM(b.booking_date >= :today)", [[{ upcoming: 2, past: 0 }], []]],
    ["FROM dtm_booking b", [[row(1, 700, "Donna", "E****"), row(2, 701, "Ubed", "N**")], []]],
  ]));
  const read = listRead({ 700: { lastname: "Evans" } }, [701]);
  t.mock.method(identity, "forList", read);
  const q = { when: "upcoming", page: 1, per_page: 25 };

  const before = (await bookings.list(565, q, false)).data;
  assert.deepEqual(before.rows.map((r) => r.guest.name), ["Donna E****", "Ubed N**"]);
  assert.equal(read.asked.length, 0);

  const after = (await bookings.list(565, q, true)).data;
  assert.deepEqual(after.rows.map((r) => r.guest.name), ["Donna Evans", "Ubed N**"]);
  assert.deepEqual([after.identity_revealed, after.identity_pending, after.notice], [true, 1, null]);
});
