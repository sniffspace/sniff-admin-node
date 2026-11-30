const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spaceTime } = require("../src/helpers/space-time.helper");

test("the same instant uses each space's time zone and the offset on the event date", () => {
  assert.match(spaceTime("2026-10-04T14:30:00Z", { state: "NSW" }), /05\/10\/2026.*1:30 am.*AEDT/i);
  assert.match(spaceTime("2026-10-04T14:30:00Z", { state: "WA" }), /04\/10\/2026.*10:30 pm.*AWST/i);
  assert.match(spaceTime("2026-06-01T14:00:00Z", { state: "SA" }), /01\/06\/2026.*11:30 pm.*ACST/i);
  assert.match(spaceTime("2026-12-01T14:00:00Z", { state: "SA" }), /02\/12\/2026.*12:30 am.*ACDT/i);
});

test("Sydney SQL wall clocks are interpreted before conversion, including ambiguous and missing times", () => {
  assert.match(spaceTime("2026-12-02 00:30:00", { state: "WA" }, "sydney"), /01\/12\/2026.*9:30 pm.*AWST/i);
  assert.equal(spaceTime("2026-10-04 02:30:00", { state: "WA" }, "sydney"), null);
  const repeated = spaceTime("2026-04-05 02:30:00", { state: "WA" }, "sydney");
  assert.match(repeated, /11:30 pm/i);
  assert.match(repeated, /12:30 am/i);
});

test("missing records and date-only values never acquire a made-up time", () => {
  for (const v of [null, "", "0000-00-00 00:00:00", "2026-10-04", "invalid"]) assert.equal(spaceTime(v, { state: "WA" }), null);
  assert.equal(spaceTime("2026-10-04T14:30:00Z", null), null);
  assert.equal(spaceTime("2026-10-04T14:30:00Z", {}), null);
  assert.match(spaceTime("2026-10-04T14:30:00Z", { space_id: 1 }), /Sydney fallback/);
});

test("a stored named offset is used where the historical booking has no location", () => {
  assert.match(spaceTime("2026-11-14T02:00:00Z", { booking_time_zone: "AWST" }), /10:00 am.*UTC\+08:00/i);
  assert.match(spaceTime("2026-11-14T02:00:00Z", { booking_time_zone: "+1100" }), /1:00 pm.*UTC\+11:00/i);
  assert.match(spaceTime("2026-11-14T02:00:00Z", { state: "WA", booking_time_zone: "AEDT" }), /10:00 am.*AWST/i);
});
