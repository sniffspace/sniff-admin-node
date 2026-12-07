const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const spaces = require("../src/modules/spaces/spaces.helper");
const history = require("../src/modules/spaces/spaces.history");
const reviews = require("../src/modules/reviews/reviews.helper");
const incidents = require("../src/modules/incidents/incidents.service");

const summerWall = new Date("2026-01-15T00:15:00Z");
const winterWall = new Date("2026-07-15T00:15:00Z");
const utcInstant = new Date("2026-01-14T13:15:00Z");
const perthSummer = /14\/01\/2026.*\b(?:0?9:15\s*pm|21:15)\b/i;
const perthWinter = /14\/07\/2026.*\b(?:10:15\s*pm|22:15)\b/i;
const paging = { page: 1, perPage: 20, limit: 20, offset: 0 };

test("space dates follow Sydney daylight saving and retain their original wall fields", () => {
  const row = spaces.shapeRow({ id: 5, state: "WA", createddate: summerWall, live_date: winterWall });
  assert.equal(row.created, summerWall);
  assert.equal(row.live_since, winterWall);
  assert.match(row.created_space_time, perthSummer);
  assert.match(row.live_since_space_time, perthWinter);
  assert.equal(spaces.shapeRow({ id: 6, state: "WA" }).created_space_time, null);
});

test("reviews use the associated space for their written time and preserve date-only booking days", () => {
  const row = { id: 6, review_type: 2, space_id: 5, linked_space_id: 5, state: "WA", booking_id: 12, booking_date: "2026-01-15", created_dt: summerWall };
  const review = reviews.shape(row);
  assert.equal(review.booking.date, "2026-01-15");
  assert.match(review.created_space_time, perthSummer);
  assert.equal(reviews.shape({ ...row, linked_space_id: null, state: null }).created_space_time, null);
  assert.match(reviews.shape({ ...row, linked_space_id: null, state: null, storedBookingTimeZone: "480" }).created_space_time, perthSummer);
});

test("the UTC app history and Sydney old-site history display the same space time for the same event", async t => {
  t.mock.method(sequelize, "query", async sql => {
    if (sql.includes("AS matching_total")) return [[{ matching_total: 1, id: 10, created_date: summerWall }]];
    if (sql.includes("FROM dtm_spaces")) return [[{ id: 5, space_id: 15, state: "WA" }]];
    if (sql.includes("COUNT(*)")) return [[{ n: 1 }]];
    if (sql.includes("FROM dtm_space_logs")) return [[{
      id: 9, createdAt: utcInstant, changes: [{ old: { live_date: null }, new: { live_date: summerWall.toISOString() } }],
    }]];
    if (sql.includes("FROM dtm_log")) return [[{ id: 10, created_date: summerWall }]];
    throw new Error("Unexpected query");
  });
  for (const source of ["app", "old_site"]) {
    const result = await history.list(5, { source, page: 1, per_page: 5 });
    assert.match(result.data.rows[0].when_space_time, perthSummer);
    if (source === "app") assert.match(result.data.rows[0].changes[0].to_space_time, perthSummer);
  }
});

test("incident list and history distinguish Sydney submissions, UTC logs and a date-only incident", async t => {
  const calls = [];
  const row = { id: 7, space_id: 5, linked_space_id: 5, state: "WA", incident_date: "2026-01-15", created_date: summerWall };
  t.mock.method(sequelize, "query", async (sql, opts) => {
    calls.push({ sql, params: opts.replacements });
    if (sql.includes("COUNT(*)")) return [[{ total: 1 }]];
    if (sql.includes("FROM dtm_guest_injury_report r")) return [[row]];
    if (sql.includes("FROM dtm_booking")) return [[]];
    if (sql.includes("FROM dtm_guest_injury_report_logs")) return [[{ id: 8, createdAt: utcInstant }]];
    throw new Error("Unexpected query");
  });
  const page = await incidents.list({ sent_from: "2026-01-15", sent_to: "2026-01-15" }, paging);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].params.start, "2026-01-15 00:00:00");
  assert.equal(calls[0].params.end, "2026-01-16 00:00:00");
  assert.equal(page.rows[0].incident_date, "2026-01-15");
  assert.match(page.rows[0].created_space_time, perthSummer);
  assert.equal(Object.hasOwn(page.rows[0], "state"), false);
  const record = await incidents.detail(7, 12, false);
  assert.match(record.data.report.created_space_time, perthSummer);
  assert.match(record.data.events[0].created_space_time, perthSummer);
  assert.deepEqual(record.data.answers, []);
  Object.assign(row, { linked_space_id: null, state: null });
  const missing = await incidents.detail(7, 12, false);
  assert.equal(missing.data.report.created_space_time, null);
  assert.equal(missing.data.events[0].created_space_time, null);
});
