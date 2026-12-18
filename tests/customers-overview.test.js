const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const app = require("../src/bootstrap/app");
const { sequelize } = require("../src/bootstrap/database");
const log = require("../src/helpers/log.helper");
const access = require("../src/services/identity-access.service");
const { identity } = require("../src/services/identity.service");
const laravel = require("../src/services/laravel.service");

const { fixture } = require("./_customer-overview");

test("Users returns the filtered totals and each latest role balance without multiplying visits, spaces or dogs", async t => {
  const { get } = fixture(t);
  const { body } = await get("?overview=1").expect(200);
  assert.equal(body.success, "1");
  const { rows, total, summary } = body.data;
  assert.equal(total, 5);
  assert.deepEqual(summary, {
    total: 5, verified: 3, unverified: 2, joined_this_month: 1, growth_this_month_pct: 33.3,
    guest_wallet_cents: 1030, guest_wallet_users: 2, host_wallet_cents: 2005, host_wallet_users: 1,
  });
  const both = rows.find(row => row.id === 2);
  assert.equal(both.sign_in, "Apple");
  assert.equal(both.user_status, "verified");
  assert.equal(both.guest_wallet_cents, 1001);
  assert.equal(both.host_wallet_cents, 2005);
  assert.equal(both.guest_bookings, 1);
  assert.equal(both.space_bookings, 5);
  assert.deepEqual(both.spaces.map(s => [s.id, s.space_no, s.name, s.status, s.bookings]), [
    [11, 1101, "East", "active", 4], [12, 1201, "West", "disabled", 1], [13, 1301, "Draft", "disabled", 0],
  ]);
  assert.equal(both.dog_count, 3);
  assert.deepEqual(both.dog_ids, [53, 52]);
  assert.deepEqual(both.dogs.map(d => [d.id, d.dogid, d.name]), [[53, 126, "Draft"], [52, 125, "Rover"]]);
  assert.equal(rows.find(row => row.id === 3).host_wallet_cents, null);
  assert.equal(rows.find(row => row.id === 4).guest_wallet_cents, null);
  assert.equal(rows.find(row => row.id === 6).host_wallet_cents, -105);
});

test("dog previews match the owner list and return at most two records per owner in one batch", async t => {
  const { db, get, reads } = fixture(t);
  db.exec(`WITH RECURSIVE pets(id) AS (VALUES (100) UNION ALL SELECT id + 1 FROM pets WHERE id < 1099)
    INSERT INTO dtm_dogs SELECT id, 2000 + id, 2, 'Dog ' || id, 0, 1 FROM pets;
    INSERT INTO dtm_dogs VALUES (1100, NULL, 3, 'Inactive', NULL, 0), (1101, 505, 3, 'Draft', 1, 0),
      (1102, 506, 5, 'Single dog', 0, 1);`);
  const { body: { data: { rows } } } = await get("?overview=1").expect(200);
  const queries = reads.filter(sql => /FROM dtm_dogs\b/.test(sql));
  assert.equal(queries.length, 1);
  assert.match(queries[0], /WHERE d\.userid IN \(:ids\)/);
  for (const row of rows) {
    const actual = db.prepare("SELECT id FROM dtm_dogs WHERE userid = ? ORDER BY id DESC").all(row.id);
    assert.equal(row.dog_count, actual.length);
    assert.deepEqual(row.dog_ids, actual.slice(0, 2).map(d => d.id));
    assert.deepEqual(row.dogs.map(d => d.id), row.dog_ids);
  }
});

test("the list and masked export match the selected account, status and any matching space exactly once", async t => {
  const { get } = fixture(t);
  for (const [query, ids] of [
    ["space_status=active", [2]], ["space_status=disabled", [6, 2]], ["space_status=none", [4]],
    ["user_status=unverified", [3]], ["user_status=verified", [6, 2]], ["user_status=suspended", [4]],
    ["user_status=deleted", [5]], ["account_type=dog", [5, 3]], ["account_type=space", [6, 4]],
    ["account_type=both&space_status=disabled&sign_in=3", [2]], ["account_type=dog&space_status=active", []],
  ]) {
    const { body: { data } } = await get("?overview=1&" + query).expect(200);
    assert.deepEqual(data.rows.map(r => r.id), ids, query);
    assert.equal(data.total, ids.length, query);
    assert.equal(data.summary.total, ids.length, query);
  }
  access.grant(10, { adminId: 1, token: "test" });
  const csv = await get("/export.csv?overview=1&account_type=both&space_status=active&user_status=verified").expect(200);
  assert.equal(csv.headers["x-export-rows"], "1");
  assert.match(csv.text, /"Blake","S\*\*\*"/);
  assert.doesNotMatch(csv.text, /smith@example|Dale|Fran|Alex|Lee/);
});

test("overview permissions mask identity, hide unrelated data and prevent ranking users by hidden balances", async t => {
  const { get, reads } = fixture(t, ["customers.view"]);
  const { body: { data } } = await get("?overview=1&account_type=both").expect(200);
  const row = data.rows[0];
  assert.equal(row.email, "a***@m***.test");
  assert.equal(row.identity, "masked");
  assert.equal(identity.forList.mock.callCount(), 0);
  assert.equal(row.guest_wallet_cents, null);
  assert.equal(row.host_wallet_cents, null);
  assert.equal(data.summary.guest_wallet_cents, null);
  assert.equal(data.summary.host_wallet_users, null);
  assert.equal(row.dog_count, null);
  assert.deepEqual(row.dogs, []);
  assert.deepEqual(row.spaces, []);
  assert.doesNotMatch(reads.join(" "), /dtm_(dog_)?transaction|dtm_dogs/);
  for (const sort of ["guest_wallet", "host_wallet", "dog_ids", "space_id"]) {
    await get("?overview=1&sort=" + sort).expect(403);
  }
  access.grant(10, { adminId: 1, token: "test" });
  const revealed = await get("?overview=1&account_type=both").expect(200);
  assert.equal(revealed.body.data.rows[0].email, "smith@example.test");
  assert.equal(revealed.body.data.rows[0].guest_wallet_cents, null);
});

test("overview sorting and distinct counting stay on the server, with no related query per customer", async t => {
  const { get, reads, db } = fixture(t);
  db.exec("INSERT INTO dtm_user (id, roll_id, account_type, active) VALUES (7,6,'dog','1'),(8,6,'dog','1'),(9,6,'dog','1'),(10,6,'dog','1'),(11,6,'dog','1'),(12,6,'dog','1')");
  const plain = await get("?per_page=10").expect(200);
  assert.equal(plain.body.data.summary, undefined);
  assert.doesNotMatch(reads.join(" "), /dtm_(dog_)?transaction|dtm_dogs|dtm_spaces|dtm_booking/);
  for (const [sort, order, first] of [
    ["guest_wallet", "desc", 2], ["host_wallet", "asc", 6], ["dog_ids", "asc", 2], ["guest_bookings", "desc", 3],
    ["space_bookings", "desc", 2], ["space_status", "asc", 2], ["space_id", "asc", 2], ["user_status", "asc", 5],
  ]) {
    const before = reads.length;
    const result = await get(`?overview=1&per_page=10&sort=${sort}&order=${order}`).expect(200);
    assert.equal(result.body.data.rows[0].id, first, sort);
    assert.ok(reads.length - before <= 5);
    assert.equal(result.body.data.summary.total, 11);
    assert.equal(result.body.data.total_pages, 2);
  }
});

test("upcoming visits exclude past, deleted, cancelled and pending records and order by the actual space instant", async t => {
  const { get } = fixture(t);
  const host = await get("/2/upcoming?role=host&per_page=2").expect(200);
  const { rows, total, page, per_page, total_pages } = host.body.data;
  assert.deepEqual([page, per_page, total, total_pages], [1, 2, 3, 2]);
  assert.deepEqual(rows.map(row => [row.id, row.booking_id, row.space_id, row.space_name]), [[92, "50093B", 11, "East"], [93, "50093B", 11, "East"]]);
  assert.equal(rows[0].start_local, "01/12/2026, 12:00 pm");
  assert.equal(rows[0].end_local, "1:00 pm");
  assert.equal(rows[0].time_zone, "AEDT");
  assert.doesNotMatch(host.text, /Secret|a\*\*\*|firstname|user_name/);
  const second = await get("/2/upcoming?role=host&page=2&per_page=2").expect(200);
  assert.deepEqual(second.body.data.rows.map(r => [r.id, r.time_zone]), [[94, "AWST"]]);
  const west = await get("/2/upcoming?role=host&space_id=12").expect(200);
  assert.equal(west.body.data.total, 1);
  assert.equal(west.body.data.rows[0].booking_id, "WEST");
  const guest = await get("/2/upcoming?role=guest").expect(200);
  assert.deepEqual(guest.body.data.rows.map(r => [r.id, r.time_zone]), [[97, "ACDT"]]);
  const empty = await get("/4/upcoming?role=host").expect(200);
  assert.deepEqual(empty.body.data.rows, []);
});

test("upcoming validates role, identifiers and bounded paging and refuses non-customer or unrelated host spaces", async t => {
  const { get } = fixture(t);
  for (const query of ["", "role=admin", "role=guest&page=0", "role=host&space_id=0", "role=host&space_id=2147483648",
    "role=guest&per_page=-1", "role=host&per_page=26", "role=host&other=1", "role=guest&page=100001"]) {
    await get("/2/upcoming?" + query).expect(400);
  }
  for (const limit of [1, 24, 25]) await get("/2/upcoming?role=guest&per_page=" + limit).expect(200);
  for (const id of [0, -1, 2147483648]) await get("/" + id + "/upcoming?role=host").expect(400);
  for (const id of [1, 2147483646, 2147483647]) await get("/" + id + "/upcoming?role=host").expect(404);
  await get("/2/upcoming?role=host&space_id=15").expect(404);
  await get("?overview=1&space_status=bad").expect(400);
  await get("?overview=1&user_status=bad").expect(400);
  await get("?overview=2").expect(400);
});

test("upcoming requires both a signed-in customer reader and booking access", async t => {
  const permissions = ["customers.view"];
  const { get, reads } = fixture(t, permissions);
  await request(app).get("/api/customers/2/upcoming?role=host").expect(401);
  await get("/2/upcoming?role=host").expect(403);
  permissions[0] = "bookings.view";
  await get("/2/upcoming?role=guest").expect(403);
  assert.equal(reads.length, 0);
});

test("registration uses only the configured customer website origin and requires edit permission", async t => {
  const oldBase = process.env.FRONTEND_BASE_URL;
  t.after(() => {
    if (oldBase === undefined) delete process.env.FRONTEND_BASE_URL;
    else process.env.FRONTEND_BASE_URL = oldBase;
  });
  const permissions = ["customers.view", "customers.edit"];
  const { get } = fixture(t, permissions);
  for (const base of ["", "javascript:alert(1)", "https://admin:bad@example.test", "https://example.test/?key=a", "https://example.test/#account"]) {
    process.env.FRONTEND_BASE_URL = base;
    const response = await get("?overview=1").expect(200);
    assert.equal(response.body.data.registration_url, null);
  }
  process.env.FRONTEND_BASE_URL = "https://customer.example.test/some/path/";
  const allowed = await get("?overview=1").expect(200);
  assert.equal(allowed.body.data.registration_url, "https://customer.example.test/create-account");
  permissions.pop();
  const denied = await get("?overview=1").expect(200);
  assert.equal(denied.body.data.registration_url, null);
});

test("mixed-case name and private email queries trim, combine with other filters and export only masked matches", async t => {
  const { get, reads } = fixture(t);
  t.mock.method(laravel, "searchUserFragments", async value => ({
    ok: true, ids: ["smith", "smith@example.test"].includes(value) ? [2, 3] : [],
  }));
  for (const term of [" blake ", "BLAKE", "  BlAkE   SmITh  ", "smith BLAKE", "Smith@EXAMPLE.test", "smith@example.test"]) {
    const query = "?overview=1&account_type=both&space_status=active&search=" + encodeURIComponent(term);
    const { body: { data } } = await get(query).expect(200);
    assert.deepEqual(data.rows.map(row => row.id), [2], term);
    assert.equal(data.summary.total, 1);
    assert.equal(data.rows[0].email, "a***@m***.test");
    const result = await get("/export.csv" + query).expect(200);
    assert.match(result.text, /"Blake","S\*\*\*"/);
    assert.doesNotMatch(result.text, /smith@example|Dale/i);
  }
  const expensive = reads.filter(sql => !sql.includes("FROM dtm_rolls"));
  for (const statement of expensive) {
    assert.match(statement, /MAX_EXECUTION_TIME\(([1-9]\d{0,2})\)/);
    assert.match(statement, /max_statement_time=0\./);
  }
});

test("an exact account ID bypasses private search and uses the same customer and export filters", async t => {
  const { get } = fixture(t);
  t.mock.method(identity, "search", async () => ({ ok: false }));
  for (const term of ["2", "#2", " #2 "]) {
    const query = "?overview=1&account_type=both&search=" + encodeURIComponent(term);
    const { body: { data } } = await get(query).expect(200);
    assert.deepEqual(data.rows.map(row => row.id), [2]);
    assert.equal(data.notice, null);
    await get("/export.csv" + query).expect(200);
  }
  assert.equal(identity.search.mock.callCount(), 0);
  const filtered = await get("?overview=1&account_type=dog&search=%232").expect(200);
  assert.equal(filtered.body.data.total, 0);
  assert.equal(filtered.body.data.summary.growth_this_month_pct, null);
});

test("unverified selection includes legacy unset verification flags, as shown on the list", async t => {
  const { get } = fixture(t);
  const { body: { data } } = await get("?overview=1&verified=0").expect(200);
  assert.deepEqual(data.rows.map(r => r.id), [5, 3]);
  assert.equal(data.summary.unverified, 2);
});

test("database deadlines return a controlled retry response for list, export and upcoming reads", async t => {
  const { get } = fixture(t);
  for (const errno of [3024, 1969]) {
    sequelize.query.mock.mockImplementation(async () => { throw Object.assign(new Error("database detail"), { parent: { errno } }); });
    for (const path of ["?overview=1", "/export.csv?overview=1", "/2/upcoming?role=host"]) {
      const result = await get(path).expect(503);
      assert.equal(result.body.success, "0");
      assert.match(result.body.message, /try again|retry/i);
      assert.doesNotMatch(result.text, /database detail|SELECT|dtm_/);
    }
  }
});

test("upcoming respects skipped and repeated Sydney hours, midnight and a different guest's account", async t => {
  const { db, get } = fixture(t);
  db.exec(`
    INSERT INTO dtm_booking (id, booking_id, user_id, space_owner_id, space_id, booking_status, is_deleted,
      booking_date, checkin_time, checkout_time, booking_time_zone, space_name) VALUES
      (111, 'LATE', 6, 2, 11, '1', 0, '2027-04-04', '2:30 am', '3:30 am', '600', 'East'),
      (112, 'EARLY', 6, 2, 11, '1', 0, '2027-04-04', '2:30 am', '3:30 am', '660', 'East'),
      (113, 'SKIPPED', 6, 2, 11, '1', 0, '2027-10-03', '2:30 am', '3:30 am', '660', 'East'),
      (114, 'NIGHT', 6, 2, 11, '1', 0, '2027-04-06', '00:00:00', '01:00:00', '660', 'East'),
      (115, 'INVALID', 6, 2, 11, '1', 0, '2027-04-06', '25:30', '01:00:00', '660', 'East');
  `);
  const response = await get("/6/upcoming?role=guest&space_id=11").expect(200);
  const { total, rows } = response.body.data;
  assert.equal(total, 3);
  assert.deepEqual(rows.map(row => [row.booking_id, row.time_zone]), [["EARLY", "AEDT"], ["LATE", "AEST"], ["NIGHT", "AEST"]]);
  assert.equal(rows[2].start_local, "06/04/2027, 12:00 am");
  const unrelated = await get("/4/upcoming?role=guest&space_id=11").expect(200);
  assert.equal(unrelated.body.data.total, 0);
});

test("the next visit page is exact across an internal batch boundary without returning every booking", async t => {
  const { db, get, reads } = fixture(t);
  const insert = db.prepare(`INSERT INTO dtm_booking (id, booking_id, user_id, space_owner_id, space_id,
    booking_status, is_deleted, booking_date, checkin_time, checkout_time, space_name)
    VALUES (?, 'FUTURE', 6, 2, 11, '1', 0, '2027-01-01', '9:00 am', '10:00 am', 'East')`);
  for (let i = 1; i <= 251; i++) insert.run(200 + i);
  const result = await get("/6/upcoming?role=guest&page=11&per_page=25").expect(200);
  assert.deepEqual(result.body.data.rows.map(row => row.id), [451]);
  assert.equal(result.body.data.total, 251);
  assert.equal(result.body.data.pagination.previous_page, 10);
  assert.equal(result.body.data.pagination.next_page, null);
  assert.equal(reads.filter(sql => sql.includes("FROM dtm_booking b")).length, 2);
});

test("the export audit never retains the typed identity, individual name fragments or lists of matching accounts", async t => {
  const { get } = fixture(t);
  t.mock.method(laravel, "searchUserFragments", async () => ({ ok: true, ids: [2, 3] }));
  await get("/export.csv?overview=1&search=smith%40example.test").expect(200);
  await get("/export.csv?search=Blake%20Smith").expect(200);
  assert.equal(log.writeActivity.mock.callCount(), 2);
  for (const call of log.writeActivity.mock.calls) {
    const metadata = call.arguments[0].newData;
    assert.doesNotMatch(JSON.stringify(metadata), /smith|blake|example\.test|\[2,3\]/i);
    assert.ok(metadata.rows > 0);
  }
});

test("the displayed dog name and public space number determine the order rather than unrelated row IDs", async t => {
  const { get, db } = fixture(t);
  db.exec("INSERT INTO dtm_dogs VALUES (60, 190, 3, 'Archie', 0, 1)");
  db.exec("UPDATE dtm_spaces SET space_id=101 WHERE id=15");
  const dogs = await get("?overview=1&sort=dog_ids&order=asc").expect(200);
  assert.deepEqual(dogs.body.data.rows.slice(0, 2).map(row => row.id), [3, 2]);
  const spaces = await get("?overview=1&sort=space_id&order=asc").expect(200);
  assert.deepEqual(spaces.body.data.rows.slice(0, 2).map(row => row.id), [6, 2]);
});

test("short numeric mobile fragments still use the private lookup when an account number is possible", async t => {
  const { get } = fixture(t);
  t.mock.method(laravel, "searchUsers", async value => ({ ok: true, ids: value === "1234567" ? [2] : [] }));
  const response = await get("?overview=1&search=1234567").expect(200);
  assert.deepEqual(response.body.data.rows.map(row => row.id), [2]);
  assert.equal(response.body.data.rows[0].mobile, "04******33");
});

test("an oversized guest history returns a bounded retry response instead of an inaccurate total or partial list", async t => {
  const { get, reads, db } = fixture(t);
  db.exec(`WITH RECURSIVE ids(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM ids WHERE i<5001)
    INSERT INTO dtm_booking (id, booking_id, user_id, space_owner_id, space_id, booking_status, is_deleted,
      booking_date, checkin_time, checkout_time, space_name)
    SELECT i+500, 'BULK', 6, 2, 11, '1', 0, '2027-01-01', '9:00 am', '10:00 am', 'East' FROM ids`);
  const response = await get("/6/upcoming?role=guest").expect(503);
  assert.equal(response.body.success, "0");
  assert.match(response.body.message, /space|Bookings/);
  assert.doesNotMatch(response.text, /BULK/);
  assert.ok(reads.filter(sql => sql.includes("FROM dtm_booking b")).length <= 21);
});
