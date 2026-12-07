// What a log entry is ABOUT. dtm_log keeps one number for it and never says what kind of record
// the number belongs to, so these tests pin the rule that a name and a link are shown only when
// the record is proven - and that the same number is never matched to the wrong kind of record.
const test = require("node:test");
const assert = require("node:assert/strict");
const logs = require("../src/modules/logs/logs.helper");
const subject = require("../src/modules/logs/logs.about");
const { database, LIST } = require("./logs-scale.fixture.cjs");

const trail = (path, payload, extra = {}) => JSON.stringify({ request: { method: "POST", path, params: {}, query: {}, payload, has_files: false },
  response: { status_code: 200, success: "1", type: "ok", message: "Request completed successfully" }, ...extra });
const entry = (id, fields) => ({ id, user_id: 7, user_name: "Test fixture", user_type: "Host", job_id: 0, log_type: "Login success",
  description: "recorded", created_date: "2026-12-01 10:00:00", ...fields });

/* One number, 1099, deliberately means four different things here: a space's row id, another
   space's published number, a dog's id and a booking's row id. */
const SPACES = [
  { id: 1099, space_id: 3001099, name: "Ubed Space" },
  { id: 372, space_id: 300372, name: "First Park" },
  { id: 1155, space_id: 300372, name: "Kimz Dog Park" },
  { id: 40, space_id: 1099, name: "Old Site Paddock" },
];
const DOGS = [{ id: 1099, name: "Bruno" }, { id: 263, name: "  " }];
const BOOKINGS = [{ id: 1099, booking_id: "5001099" }, { id: 80, booking_id: "50080" }, { id: 50080, booking_id: "50050080" }, { id: 44, booking_id: "50044" }];
const others = { dtm_spaces: SPACES, dtm_dogs: DOGS, dtm_booking: BOOKINGS };

const aboutOf = async (t, rows) => {
  database(t, rows, others);
  const { data } = await logs.page({}, { ...LIST, perPage: 50, sort: "id", order: "asc" });
  return new Map(data.rows.map((r) => [r.id, r.about]));
};

test("an API call is about the record its own request field names, and the same number is never crossed between kinds", async (t) => {
  const about = await aboutOf(t, [
    entry(1, { log_type: "api:space-details", job_id: 1099, save_new_data: trail("/api/spaces/space-details", { space_id: 1099 }) }),
    entry(2, { log_type: "api:dog-details", job_id: 1099, save_new_data: trail("/api/dogs/dog-details", { dog_id: "1099" }) }),
    entry(3, { log_type: "api:add-review", job_id: 1099, save_new_data: trail("/api/reviews/add-review", { booking_id: 1099, rating: 5 }) }),
    entry(4, { log_type: "api:create-dog", job_id: 1099, save_new_data: trail("/api/dogs/create-dog", { name: "Bruno" }) }),
    entry(5, { log_type: "api:messages", job_id: 1099, save_new_data: trail("/api/chat/1099/messages", {}) }),
  ]);
  assert.deepEqual([about.get(1).kind, about.get(1).label, about.get(1).href], ["space", "Ubed Space", "/spaces/1099"]);
  assert.deepEqual([about.get(2).kind, about.get(2).label, about.get(2).href], ["dog", "Bruno", "/dogs/1099"]);
  assert.deepEqual([about.get(3).kind, about.get(3).label, about.get(3).href], ["booking", "Booking #5001099", "/bookings/1099"]);
  /* no field carried the number: the dogs API answered with the dog it made */
  assert.deepEqual([about.get(4).kind, about.get(4).href], ["dog", "/dogs/1099"]);
  /* a chat number is no space, dog or booking: it is shown as the number it is and linked to nothing */
  assert.deepEqual([about.get(5).kind, about.get(5).label, about.get(5).href], ["record", "Record #1099", null]);
  assert.match(about.get(5).hint, /without saying what kind of record/);
});

test("a number inside a text field of the request is not mistaken for the record's number", () => {
  const head = trail("/api/support/contact", { message: "see \"space_id\":1099, thanks", id: 5 });
  assert.equal(subject.refOf({ log_type: "api:contact", job_id: 1099, request_head: head }).kind, "record");
});

test("an entry that stores a space's name is about that space, and is linked only to the space carrying that name", async (t) => {
  const about = await aboutOf(t, [
    /* the app's "300" + row id form */
    entry(1, { log_type: "Space Updated", job_id: 3001099, space_name: "Ubed Space" }),
    /* the old site's published number: row 1099 is a DIFFERENT space, so the name decides */
    entry(2, { log_type: "Space Updated", job_id: 1099, space_name: "Old Site Paddock" }),
    /* two spaces share the published number 300372, and 300372 is also "300" + row 372 */
    entry(3, { log_type: "Space Calendar Updated", job_id: 300372, space_name: "Kimz Dog Park" }),
    /* an injury report files its OWN number beside the space's name: 372 is not the space */
    entry(4, { log_type: "Guest Injury Report", job_id: 372, space_name: "Ubed Space" }),
    /* renamed since: nothing on file carries the stored name, so there is no link to guess at */
    entry(5, { log_type: "Space Updated", job_id: 3001099, space_name: "Ubed's Old Name" }),
    entry(6, { log_type: "Space Review Hidden", job_id: 0, space_name: "Ubed Space" }),
  ]);
  assert.deepEqual([about.get(1).label, about.get(1).href], ["Ubed Space", "/spaces/1099"]);
  assert.deepEqual([about.get(2).label, about.get(2).href], ["Old Site Paddock", "/spaces/40"]);
  assert.deepEqual([about.get(3).label, about.get(3).href], ["Kimz Dog Park", "/spaces/1155"]);
  assert.deepEqual([about.get(4).kind, about.get(4).label, about.get(4).href], ["space", "Ubed Space", null]);
  assert.deepEqual([about.get(5).label, about.get(5).href], ["Ubed's Old Name", null]);
  assert.match(about.get(5).hint, /could not be matched to one space/);
  assert.deepEqual([about.get(6).kind, about.get(6).label, about.get(6).href], ["space", "Ubed Space", null]);
});

test("the app's own dog and space events carry the record's row id", async (t) => {
  const about = await aboutOf(t, [
    entry(1, { log_type: "add_dog", job_id: 1099 }),
    entry(2, { log_type: "update_dog", job_id: 263 }),
    entry(3, { log_type: "delete_dog", job_id: 999 }),
    entry(4, { log_type: "create_space", job_id: 1155, space_name: "Untitled draft" }),
    entry(5, { log_type: "delete_space", job_id: 77 }),
  ]);
  assert.deepEqual([about.get(1).label, about.get(1).href], ["Bruno", "/dogs/1099"]);
  assert.deepEqual([about.get(2).label, about.get(2).href], ["Unnamed dog", "/dogs/263"]);
  assert.deepEqual([about.get(3).label, about.get(3).href, about.get(3).hint], ["Dog #999", null, "This dog is no longer on file."]);
  /* the name the entry stored is what it was called then */
  assert.deepEqual([about.get(4).label, about.get(4).href], ["Untitled draft", "/spaces/1155"]);
  assert.deepEqual([about.get(5).label, about.get(5).href], ["Space #77", null]);
});

test("a booking is found by its code or by its record number, and never linked when the number is both", async (t) => {
  const about = await aboutOf(t, [
    entry(1, { log_type: "api:cancel-booking", job_id: 50044, space_name: "Ubed Space", save_new_data: trail("/api/bookings/cancel-booking", { booking_id: "50044" }) }),
    entry(2, { log_type: "api:start", job_id: 44, save_new_data: trail("/api/chat/start", { booking_id: 44 }) }),
    /* 50080 is the code of booking 80 AND the record number of another booking */
    entry(3, { log_type: "api:cancel-booking", job_id: 50080, save_new_data: trail("/api/bookings/cancel-booking", { booking_id: 50080 }) }),
    entry(4, { log_type: "api:cancel-booking", job_id: 9, save_new_data: trail("/api/bookings/cancel-booking", { booking_id: 9 }) }),
  ]);
  assert.deepEqual([about.get(1).label, about.get(1).href, about.get(1).detail], ["Booking #50044", "/bookings/44", "Ubed Space"]);
  assert.deepEqual([about.get(2).label, about.get(2).href], ["Booking #50044", "/bookings/44"]);
  assert.deepEqual([about.get(3).label, about.get(3).href], ["Booking #50080", null]);
  assert.match(about.get(3).hint, /code of one booking and the record number of another/);
  assert.deepEqual([about.get(4).label, about.get(4).href, about.get(4).hint], ["Booking #9", null, "This booking is no longer on file."]);
});

test("an entry about no record says so in words, never with a blank or a dash", async (t) => {
  const about = await aboutOf(t, [entry(1, {}), entry(2, { log_type: "payment_intent.succeeded", job_id: 55 })]);
  assert.deepEqual([about.get(1).kind, about.get(1).label, about.get(1).href], ["none", "General", null]);
  assert.deepEqual([about.get(2).kind, about.get(2).label], ["record", "Record #55"]);
  for (const a of about.values()) assert.ok(a.label.trim().length > 1 && a.hint.trim().length > 10);
});

test("the names are read with one bounded statement per kind, and a failed read never fails the list", async (t) => {
  const rows = Array.from({ length: 30 }, (_, i) => entry(i + 1, i % 2
    ? { log_type: "api:space-details", job_id: 1099, save_new_data: trail("/api/spaces/space-details", { space_id: 1099 }) }
    : { log_type: "add_dog", job_id: 1099 }));
  const calls = database(t, rows, others);
  const first = await logs.page({}, { ...LIST, perPage: 25 });
  const named = calls.filter((c) => /FROM dtm_(spaces|dogs|booking)/.test(c.sql));
  assert.equal(named.length, 2, "one statement for the spaces, one for the dogs, whatever the page holds");
  for (const c of named) { assert.match(c.sql, /FORCE INDEX \(PRIMARY\) WHERE id IN/); assert.ok(c.replacements.ids.length <= 2); }
  assert.equal(first.data.rows.filter((r) => r.about.href).length, 25);

  /* the same page when the spaces table cannot be read: the entries are still listed, by number */
  const { sequelize } = require("../src/bootstrap/database");
  const inner = sequelize.query.bind(sequelize);
  t.mock.method(sequelize, "query", async (sql, options) => {
    if (/FROM dtm_spaces/.test(sql)) throw Object.assign(new Error("Query execution was interrupted, maximum statement execution time exceeded"), { errno: 3024 });
    return inner(sql, options);
  });
  const second = await logs.page({}, { ...LIST, perPage: 25 });
  assert.equal(second.status, "1");
  const space = second.data.rows.find((r) => r.about.kind === "space").about;
  assert.deepEqual([space.label, space.href], ["Space #1099", null]);
  assert.match(space.hint, /could not be read just now/);
  assert.ok(second.data.rows.some((r) => r.about.href === "/dogs/1099"));
});

test("the entry page names the same subject as the list, and the list's own words for who and what it covers", async (t) => {
  database(t, [entry(5, { log_type: "api:space-details", job_id: 1099, save_new_data: trail("/api/spaces/space-details", { space_id: 1099 }) })], others);
  const one = await logs.one(5, false);
  assert.deepEqual([one.data.about.label, one.data.about.href], ["Ubed Space", "/spaces/1099"]);
  const list = await logs.page({ from: "2026-12-01", to: "2026-12-01" }, LIST);
  assert.equal(list.data.scope, "every entry on 1 Dec 2026");
  assert.equal(list.data.rows[0].who.label, "Test fixture");
  assert.equal(list.data.rows[0].who.href, "/customers/7");
  assert.equal((await logs.page({ from: "2026-11-30", to: "2026-12-01", user_id: 7 }, LIST)).data.scope, "one person's own entries from 30 Nov 2026 to 1 Dec 2026");
});
