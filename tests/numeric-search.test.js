const { test } = require("node:test");
const assert = require("node:assert/strict");
const { fixture } = require("./_customer-overview");
const { identity } = require("../src/services/identity.service");
const laravel = require("../src/services/laravel.service");
const bookings = require("../src/modules/bookings/bookings.queries");
const reviews = require("../src/modules/reviews/reviews.queries");
const spaces = require("../src/modules/spaces/spaces.queries");
const dogs = require("../src/modules/dogs/dogs.queries");
const incidents = require("../src/modules/incidents/incidents.service");
const calendar = require("../src/modules/spaces/calendar/calendar.bookings");
const bank = require("../src/modules/finance/finance.sniffbank");
const ledger = require("../src/modules/finance/finance.ledger");

test("119 finds first, middle and final account digits on the full Users list, filtered pages and masked CSV", async t => {
  const { db, get } = fixture(t);
  t.mock.method(identity, "search", async () => ({ ok: true, ids: [] }));
  const add = db.prepare("INSERT INTO dtm_user (id,roll_id,firstname,account_type,active,is_deleted) VALUES (?,?,?,?,?,?)");
  for (const id of [119, 1198, 50119, 91196, 99111929]) add.run(id, 6, "Amit", "dog", "1", "0");
  add.run(91197, 6, "Amelia", "dog", "1", "0");
  add.run(91198, 6, "Amit", "space", "1", "0");
  add.run(91199, 1, "Amit", "dog", "1", "0");
  const url = "?overview=1&account_type=dog&order=asc&sort=id&search=";
  const all = await get(url + "119").expect(200);
  assert.deepEqual(all.body.data.rows.map(r => r.id), [119,1198,50119,91196,91197,99111929]);
  assert.equal(all.body.data.summary.total, 6);
  for (const text of ["Amit 119", "119   amit", "119 AMIT 119"]) {
    const query = url + encodeURIComponent(text);
    const page = (await get(query).expect(200)).body.data;
    assert.deepEqual(page.rows.map(r => r.id), [119,1198,50119,91196,99111929]);
    assert.equal(page.total, 5);
    assert.equal(page.summary.total, 5);
    assert.ok(page.rows.every(r => r.email === "a***@m***.test"));
    const csv = await get("/export.csv" + query).expect(200);
    assert.equal((csv.text.match(/"Amit"/g) || []).length, 5);
    assert.doesNotMatch(csv.text, /Amelia|91198|91199/);
  }
  assert.deepEqual((await get(url + "%23119")).body.data.rows.map(r => r.id), [119]);
  assert.equal((await get(url + "unmatched%20119")).body.data.total, 0);
  for (let id = 11960; id < 11970; id++) add.run(id, 6, "Amit", "dog", "1", "0");
  const second = (await get(url + "119&per_page=10&page=2").expect(200)).body.data;
  assert.equal(second.total, 16);
  assert.equal(second.total_pages, 2);
  assert.deepEqual(second.rows.map(r => r.id), [11968,11969,50119,91196,91197,99111929]);
});

test("a numeric email fragment can find a masked customer without a matching account ID", async t => {
  const { get } = fixture(t);
  t.mock.method(laravel, "searchUsers", async () => ({ ok: true, ids: [] }));
  t.mock.method(laravel, "searchUserFragments", async text => ({ ok: true, ids: text === "119" ? [2] : [] }));
  const { body } = await get("?overview=1&search=119").expect(200);
  assert.deepEqual(body.data.rows.map(r => r.id), [2]);
  assert.equal(body.data.rows[0].email, "a***@m***.test");
});

test("numeric fragments keep matching when the private search is unavailable, with a notice and no partial export", async t => {
  const { get, db } = fixture(t);
  db.exec("INSERT INTO dtm_user (id,roll_id,firstname) VALUES (81192,6,'Amit')");
  t.mock.method(identity, "search", async () => ({ ok: false }));
  const { body } = await get("?overview=1&search=Amit%20119").expect(200);
  assert.deepEqual(body.data.rows.map(r => r.id), [81192]);
  assert.ok(body.data.notice);
  await get("/export.csv?overview=1&search=Amit%20119").expect(503);
});

test("numeric fragments use bound digit patterns for records, linked accounts and reports", async t => {
  t.mock.method(identity, "search", async () => ({ ok: true, ids: [] }));
  const input = { search: "119" };
  const queries = [
    [bookings.buildWhere(input).where, ["b.id"]],
    [reviews.buildWhere(input).sql, ["r.id"]],
    [spaces.buildWhere(input).where, ["s.id", "s.space_id"]],
    [dogs.buildWhere(input).sql, ["d.id", "d.dogid", "d.userid"]],
    [incidents.filters(input).where, ["r.id"]],
    [(await calendar.searchWhere("119")).sql, ["b.id"]],
    [(await ledger.whereOf(input)).sql, ["t.id", "t.userid"]],
    [(await bank.searchWhere("119", "x.userid")).sql, ["x.userid"]],
    [(await bank.movementWhere(input)).sql, ["t.id", "t.userid", "t.booking_id"]],
  ];
  for (const [sql, columns] of queries) {
    for (const column of columns) assert.ok(sql.includes("CAST(" + column + " AS CHAR) LIKE :"), column);
    assert.doesNotMatch(sql, /119/);
  }
});

test("a booking or linked dog can be found by digits inside the ID and by a code suffix", async t => {
  const { sequelize } = require("../src/bootstrap/database");
  const { searchFiltersFor } = require("../src/modules/dogs/dogs.helper");
  const calls = [];
  t.mock.method(identity, "search", async () => ({ ok: true, ids: [] }));
  t.mock.method(sequelize, "query", async (sql, { replacements } = {}) => {
    calls.push({ sql, replacements });
    if (sql.includes("dtm_booking_dog")) return [[{ dog_id: 72 }]];
    return [[]];
  });
  await bookings.queries.list({ search: "119" }, { limit: 25, perPage: 25, offset: 0, sort: "id", order: "asc" });
  const index = calls.find(c => c.sql.includes("idx_booking_space_covering"));
  assert.match(index.sql, /CAST\(b\.id AS CHAR\) LIKE :code/);
  assert.equal(index.replacements.code, "%119%");
  const { filters } = await searchFiltersFor({ search: "Milo 119 #96B" }, false);
  const { sql, params } = dogs.buildWhere(filters);
  assert.match(sql, /CAST\(d\.userid AS CHAR\) LIKE :ownerWord1/);
  assert.match(sql, /d\.id IN \(:linkedDogs2\)/);
  assert.equal(params.ownerWord1, "%119%");
  assert.deepEqual(params.linkedDogs2, [72]);
  assert.ok(calls.some(c => c.replacements?.bookingCode === "%96B%" && !c.sql.includes("LIMIT 20")));
});

test("provider and visit reports use fragments for plain references and exact hashes", async t => {
  const { sequelize } = require("../src/bootstrap/database");
  const { readReport } = require("../src/modules/finance/provider-bookings.queries");
  const calls = [];
  t.mock.method(sequelize, "query", async (sql, { replacements }) => {
    calls.push({ sql, replacements });
    return [[]];
  });
  for (const search of ["119", "96b", "#119"]) {
    await readReport({ search }, { perPage: 25, offset: 0, sort: "id", order: "desc" });
  }
  assert.match(calls[0].sql, /CAST\(b\.id AS CHAR\) LIKE :referencePart/);
  assert.equal(calls[0].replacements.referencePart, "%119%");
  assert.match(calls[1].sql, /b\.booking_id LIKE :referencePart/);
  assert.equal(calls[1].replacements.referencePart, "%96B%");
  assert.doesNotMatch(calls[2].sql, /:referencePart/);
  assert.equal(calls[2].replacements.rowId, 119);
});

test("admin users combine account fragments with first name, role and exact filters", async t => {
  const models = require("../src/models");
  const { listAdmins } = require("../src/modules/access/access.helper");
  t.mock.method(models.Roll, "findAll", async () => [{ id: 1, name: "Support", access_level: "admin" }]);
  t.mock.method(models.User, "findAll", async () => [51190, 51191, 999].map(id => ({
    id, firstname: "Amit", roll_id: 1, active: id === 51191 ? "0" : "1",
  })));
  const data = await listAdmins({ page: 1, perPage: 25, search: "SUPP 119 Amit", active: "1" });
  assert.equal(data.total, 1);
  assert.deepEqual(data.rows.map(row => row.id), [51190]);
});

test("account numbers and visible phone digits participate in both customer search and picker results", async t => {
  const { get, db } = fixture(t);
  t.mock.method(identity, "search", async () => ({ ok: true, ids: [] }));
  db.exec(`INSERT INTO dtm_user (id,roll_id,firstname,accountid,mobile,active,is_deleted) VALUES
    (61,6,'Amit',81192,'04******33','1','0'),(62,6,'Amit',9988,'04*****119','1','0'),
    (63,6,'Anne',81191,'04******33','1','0')`);
  const { body } = await get("?overview=1&search=119%20amit&sort=id&order=asc").expect(200);
  assert.deepEqual(body.data.rows.map(row => row.id), [61, 62]);
  const { options } = require("../src/modules/coupons/coupons.helper");
  const page = await options("customers", { search: "amit 119", page: 1 }, false);
  assert.equal(page.total, 2);
  assert.deepEqual(page.rows.map(row => row.id).sort(), [61, 62]);
});
