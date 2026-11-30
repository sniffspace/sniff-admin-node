const { test } = require("node:test");
const assert = require("node:assert/strict");
const { shapeRow } = require("../src/modules/bookings/bookings.helper");
const request = require("supertest");
const app = require("../src/bootstrap/app");

test("Australian offsets display as booking timezone names", () => {
  for (const [offset, expected] of [[660, "AEDT"], [630, "ACDT"], [600, "AEST"], [570, "ACST"], [480, "AWST"], ["AEDT", "AEDT"]]) {
    assert.equal(shapeRow({ booking_time_zone: offset }, null, false).zone, expected);
  }
});

test("booking activity requires a signed-in admin", async () => {
  await request(app).get("/api/bookings/10/history").expect(401);
});
