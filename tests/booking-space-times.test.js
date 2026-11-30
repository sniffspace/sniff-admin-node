const { test } = require('node:test');
const assert = require('node:assert/strict');
const { shapeRow } = require('../src/modules/bookings/bookings.helper');
const { shapeMessage, messages } = require('../src/modules/chat/chat.helper');
const { history } = require('../src/modules/bookings/bookings.history');
const { sequelize } = require('../src/bootstrap/database');

test('booking creation uses the event date and the space location before its stored offset', () => {
  const booking = { state: 'WA', booking_time_zone: '660', booking_created_dt: '2026-12-01 15:30:00' };
  const row = shapeRow(booking, null);
  assert.match(row.booked_space_time, /01\/12\/2026.*11:30\s*pm.*AWST/i);
  assert.ok(row.booked.startsWith('2026-12-02T02:30:00'));
});

test('chat messages use the actual linked space, with no space label for an unrelated conversation', () => {
  const record = { chat_datetime: '2026-12-01 15:30:00' };
  assert.match(shapeMessage(record, {}, { state: 'SA' }).sent_space_time, /02\/12\/2026.*2:00\s*am.*ACDT/i);
  assert.equal(shapeMessage(record, {}).sent_space_time, null);
  const epoch = Date.parse('2026-12-01T15:30:00Z');
  const appMessage = { chat_datetime: '2026-12-02 02:30:00', timestamp: epoch };
  assert.match(shapeMessage(appMessage, {}, { state: 'WA' }).sent_space_time, /01\/12\/2026.*11:30\s*pm.*AWST/i);
  assert.match(shapeMessage({ ...record, timestamp: 123 }, {}, { state: 'WA' }).sent_space_time, /01\/12\/2026.*11:30\s*pm.*AWST/i);
});

test('booking history gives matching local times for UTC activity and a Sydney legacy status', async t => {
  t.mock.method(sequelize, 'query', async sql => {
    if (sql.includes('FROM dtm_booking b ')) return [[{ id: 1, state: 'WA' }]];
    if (sql.includes('FROM dtm_booking_logs ')) return [[{ row_id: '3', stamp: '2026-10-03 16:30:00', action: 'CREATE' }]];
    if (sql.includes('FROM dtm_booking_log ')) return [[{ row_id: '2', stamp: '2026-10-04 03:30:00', booking_status: '1' }]];
    if (sql.includes('FROM dtm_reschedule_log')) return [[]];
    return [[{ id: 1 }]];
  });
  const response = await history(1, undefined, false);
  assert.equal(response.data.rows.length, 2);
  for (const event of response.data.rows) assert.match(event.space_time, /04\/10\/2026.*12:30\s*am.*AWST/i);
});

test('a chat page resolves event spaces in one read and suppresses conflicting simultaneous bookings', async t => {
  let clockQueries = 0;
  t.mock.method(sequelize, 'query', async (sql, { replacements }) => {
    if (sql.includes('SELECT id, dog_owner_id')) return [[{ id: 7, dog_owner_id: 2, space_owner_id: 3 }]];
    if (sql.includes('SELECT m.id, m.booking_id')) return [[{ id: 7, space_id: 11, state: 'QLD' }]];
    if (sql.includes('COUNT(*) AS total')) return [[{ total: 3 }]];
    if (sql.includes('SELECT e.idx')) {
      clockQueries++;
      assert.equal(replacements.g0, 2);
      assert.equal(replacements.h0, 3);
      assert.equal(replacements.t0, '2026-11-20 01:00:00.000');
      assert.match(sql, /prior\.booking_created_dt <= e\.instant/);
      return [[{ idx: 0, booking_row: null },
        { idx: 1, booking_row: 12, space_id: 21, state: 'WA' },
        { idx: 2, booking_row: 14, space_id: 21, state: 'WA' }, { idx: 2, booking_row: 15, space_id: 31, state: 'NSW' }]];
    }
    return [[3, 2, 1].map(id => ({ id, chat_id: 7, chat_datetime: '2026-11-20 0' + id + ':00:00' }))];
  });
  const result = await messages(7, { limit: 3 });
  assert.equal(clockQueries, 1);
  assert.match(result.data.rows[0].sent_space_time, /11:00\s*am.*AEST/i);
  assert.match(result.data.rows[1].sent_space_time, /10:00\s*am.*AWST/i);
  assert.equal(result.data.rows[2].sent_space_time, null);
});
