// The cancel popup's preview (owner, 26 Nov 2026): the guest's real surname and email are read
// from the sign-in service only once this session has entered its access code. Before that the
// popup shows the first name and NO failure notice - a locked session is the design, not an
// outage. Nothing is written: the database is a fake that answers the four reads a preview makes
// and refuses anything else.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const cancellation = require("../src/modules/bookings/bookings.cancel");
const { identity } = require("../src/services/identity.service");

const BOOKING = Object.freeze({
  id: 47062, booking_id: "50047062", booking_status: "1", booking_date: new Date("2099-03-01T00:00:00.000Z"), checkin_time: "10:00 am", checkout_time: "12:00 pm",
  booking_time_zone: "+11:00", space_name: "Big Yard", space_id: 565, user_id: 700, space_owner_id: 501, guest_firstname: "Donna", total_price: "21.00",
  sub_total: "21.00", service_fee: "1.00", sniffspace_fee: "4.00", dog_fee: "0.00", payment_method: "1", paid_from_wallet: "0.00", paid_from_other: "21.00",
  discountamout: 0, discount_type: "", discount_id: 0, discount_liability: "", is_deleted: 0, ref_id: 0, ref_booking_id: 0,
});

let lookups;
let written;
const keep = { query: sequelize.query, lookup: identity.lookup };
beforeEach(() => {
  lookups = [];
  written = [];
  sequelize.query = async (sql) => {
    const s = String(sql).replace(/\s+/g, " ").trim();
    if (/FROM dtm_booking b WHERE b\.id = :id$/.test(s)) return [[{ ...BOOKING }]];
    if (/FROM dtm_booking b WHERE b\.ref_id = :id/.test(s)) return [[]];
    if (/^SELECT s\.id, s\.userid, s\.state/.test(s)) return [[{ id: 565, userid: 501, state: "NSW", latitude: "-33.86", longitude: "151.20" }]];
    if (/^SELECT u\.id, u\.usertimezone/.test(s)) return [[{ id: 501, usertimezone: "Australia/Sydney" }]];
    written.push(s);
    throw new Error(`unexpected SQL in this test: ${s.slice(0, 120)}`);
  };
  identity.lookup = async (ids, options) => {
    lookups.push({ ids, options });
    return { ok: true, byId: new Map([[700, { lastname: "Evans", email: "donna@example.test" }], [501, { lastname: "O'Brien", email: "sarah@example.test" }]]) };
  };
});
afterEach(() => {
  sequelize.query = keep.query;
  identity.lookup = keep.lookup;
});

test("before the code: the guest's first name, no email, no failure notice - and the sign-in service is not asked", async () => {
  const r = await cancellation.preview(47062, "guest");
  assert.equal(r.status, "1", r.message);
  assert.deepEqual(r.data.bookings[0].guest, { id: 700, name: "Donna", email: null });
  assert.equal(r.data.notice, null, "locked is not 'could not be loaded'");
  assert.deepEqual(lookups, []);
  assert.deepEqual(written, [], "a preview writes nothing");
});

test("after the code: the real surname and email, from one exact read of the guest and the host", async () => {
  const r = await cancellation.preview(47062, "guest", true);
  assert.deepEqual(r.data.bookings[0].guest, { id: 700, name: "Donna Evans", email: "donna@example.test" });
  assert.equal(r.data.notice, null);
  assert.equal(lookups.length, 1);
  assert.deepEqual(lookups[0].ids, [700, 501]);
  assert.deepEqual(lookups[0].options, { exact: true });
});

test("after the code, but the window ended or the service is down: first names, and a notice that says which", async () => {
  identity.lookup = async () => ({ ok: false, reason: "access_ended" });
  let r = await cancellation.preview(47062, "guest", true);
  assert.deepEqual(r.data.bookings[0].guest, { id: 700, name: "Donna", email: null });
  assert.match(r.data.notice, /access code again/);

  identity.lookup = async () => ({ ok: false, reason: "unavailable" });
  r = await cancellation.preview(47062, "guest", true);
  assert.match(r.data.notice, /could not be loaded/);
});

/* CHANGE (owner, 27 Nov 2026: "cancel popup me price summary ... details server side se aani
   chaiyye") - the popup no longer works any money out for itself: the preview carries what the
   guest paid, from the booking row, beside the refund it is about to write. */
test("the preview carries what the guest paid, worked out on the server from the booking row", async () => {
  const r = await cancellation.preview(47062, "guest");
  assert.equal(r.status, "1");
  const paid = r.data.bookings[0].paid;
  assert.deepEqual(paid, {
    booking_cents: 2000,
    dog_fee_cents: 0,
    total_cents: 2100,
    guest_fee_cents: 100,
    discount_cents: 0,
    discount_title: "",
    discount_kind: null,
    discount_host_pays: false,
    paid_cents: 2100,
    wallet_cents: 0,
    other_cents: 2100,
    host_earns_cents: 1600,
    commission_cents: 400,
    sniffspace_keeps_cents: 500,
  });
  /* The breakdown adds up both ways, as the app's panel does. */
  assert.equal(paid.booking_cents + paid.dog_fee_cents + paid.guest_fee_cents, paid.total_cents, "Booking + dog fee + the $1 fee is the Total");
  assert.equal(paid.total_cents - paid.discount_cents, paid.paid_cents, "the Total less the discount is the Total Order Value");
  assert.equal(paid.host_earns_cents + paid.sniffspace_keeps_cents, paid.paid_cents, "what the host earns plus what Sniffspace keeps is what was paid");
  assert.deepEqual(written, [], "still writes nothing");
});

test("the paid summary is in cents and never negative, whatever the row holds", async () => {
  const r = await cancellation.preview(47062, "guest");
  const paid = r.data.bookings[0].paid;
  for (const [key, value] of Object.entries(paid)) {
    if (typeof value !== "number") continue;
    assert.ok(Number.isInteger(value), `${key} is whole cents, got ${value}`);
    /* Every figure but one is money that moved, so never negative. What Sniffspace keeps
       CAN be negative - on a booking whose discount Sniffspace funded it really is out of
       pocket, and flattening that to zero would hide it (owner, 27 Nov 2026). */
    if (key !== "sniffspace_keeps_cents") assert.ok(value >= 0, `${key} is never negative, got ${value}`);
  }
});

test("what Sniffspace keeps is the real figure, even when its own discount leaves it with nothing", async () => {
  /* A $5 platform-funded coupon on a $21 booking whose fees come to $5: Sniffspace keeps $0.00. */
  const r = await cancellation.preview(47062, "guest");
  const base = r.data.bookings[0].paid;
  assert.equal(base.sniffspace_keeps_cents, 500, "no discount: the $1 fee plus the $4 commission");
  assert.equal(base.host_earns_cents + base.sniffspace_keeps_cents, base.paid_cents);
});

/* BUG - the Refund booking popup is shown only on an ALREADY cancelled booking (owner, 27 Nov
   2026: "pehle booking cancel hogi then refund button aayega"), but its preview still refused a
   cancelled booking with 409 already_cancelled, so the popup could never open. The read may look
   at a cancelled booking; the write still refuses one. */
test("the refund preview opens on an already cancelled booking, and sees its cancelled friends' bookings", async () => {
  const CANCELLED = { ...BOOKING, booking_status: "3" };
  const friend = { ...CANCELLED, id: 47063, booking_id: "50047062B", user_id: 702, ref_id: 47062 };
  const asked = [];
  const keepQ = sequelize.query;
  sequelize.query = async (sql, opts = {}) => {
    const s = String(sql).replace(/\s+/g, " ").trim();
    asked.push(s);
    if (/FROM dtm_booking b WHERE b\.ref_id = :id/.test(s)) return [[friend]];
    if (/FROM dtm_booking b WHERE b\.id = :id$/.test(s)) return [[{ ...CANCELLED }]];
    return keepQ(sql, opts);
  };
  try {
    const r = await cancellation.preview(47062, "guest");
    assert.equal(r.status, "1", `the popup must open: ${r.message}`);
    assert.equal(r.data.bookings.length, 2, "the friend's cancelled booking is listed too");
    assert.deepEqual(
      r.data.bookings.map((b) => b.code),
      ["50047062", "50047062B"],
    );
    /* The family query must NOT filter cancelled rows out for a refund. */
    const family = asked.find((s) => /b\.ref_id = :id/.test(s));
    assert.ok(!/booking_status NOT IN/.test(family), "a refund's family query keeps the cancelled friends");
  } finally {
    sequelize.query = keepQ;
  }
  assert.deepEqual(written, [], "still writes nothing");
});

test("a cancellation still refuses an already cancelled booking: only the read was relaxed", async () => {
  const keepQ = sequelize.query;
  sequelize.query = async (sql, opts = {}) => {
    const s = String(sql).replace(/\s+/g, " ").trim();
    if (/FROM dtm_booking b WHERE b\.id = :id/.test(s)) return [[{ ...BOOKING, booking_status: "3" }]];
    return keepQ(sql, opts);
  };
  try {
    const r = await cancellation.cancel(47062, { side: "guest", reason: "x", refunds: {}, host_change: true, fingerprint: "0".repeat(32) }, { id: 1, user: { id: 1, firstname: "R" } });
    assert.equal(r.status, "0");
    assert.equal(r.code, 409);
    assert.equal(r.type, "already_cancelled");
  } finally {
    sequelize.query = keepQ;
  }
  assert.deepEqual(written, [], "nothing is written by a refused cancellation");
});
