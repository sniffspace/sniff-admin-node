const { test } = require('node:test');
const assert = require('node:assert/strict');
const space = require('../src/modules/spaces/spaces.helper');
const edit = require('../src/modules/spaces/spaces.edit');
const { queries } = require('../src/modules/spaces/spaces.queries');

test('opening old space records tolerates a JSON null, non-list photo fields and scalar opening times', async t => {
  const record = { id: 4, name: 'Fixture garden', monday: '1', activities: 'null', amenities: '{}',
    photourls_aws: '{}', photourls: '["https://example.test/park.jpg"]' };
  t.mock.method(queries, 'one', async () => record);
  t.mock.method(queries, 'lookups', async () => []);
  t.mock.method(queries, 'bookingCounts', async () => []);
  t.mock.method(queries, 'calendar', async () => [{ working_hours: { start_time: { Monday: '09:00' }, end_time: { Monday: '10:00' } }, special_working_hours: 'null' }]);
  const { data } = await space.getOne(4);
  assert.deepEqual(data.space.activities, []);
  assert.deepEqual(data.space.photos, ['https://example.test/park.jpg']);
  assert.deepEqual(data.calendar.weekly[0].times, [{ from: '09:00', to: '10:00' }]);
  assert.deepEqual(data.calendar.special_dates, []);
  const form = edit.formOf(record);
  assert.deepEqual(form.activities, []);
  assert.deepEqual(form.amenities, []);
  assert.equal(form.photos[0].main, 'https://example.test/park.jpg');
});
