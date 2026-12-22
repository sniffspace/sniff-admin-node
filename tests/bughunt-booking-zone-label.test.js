const { test } = require('node:test');
require('./_setup');
const assert = require('node:assert/strict');
const { shapeRow } = require('../src/modules/bookings/bookings.helper');

/* The zone shown beside a booking's times: a named Australian zone, or an explicit offset for anything else. */
const zoneOf = (booking_time_zone) => shapeRow({ id: 1, booking_status: '1', booking_time_zone }, null).zone;

test('a booking recorded west of UTC shows a minus sign in its zone label', () => {
  assert.equal(zoneOf('-300'), 'UTC-05:00');
  assert.equal(zoneOf('-570'), 'UTC-09:30');
});

test('the zone labels already right keep their words', () => {
  assert.equal(zoneOf('600'), 'AEST');
  assert.equal(zoneOf('660'), 'AEDT');
  assert.equal(zoneOf('0'), 'UTC');
  assert.equal(zoneOf('60'), 'UTC+01:00');
  assert.equal(zoneOf('900'), 'Unknown timezone');
});
