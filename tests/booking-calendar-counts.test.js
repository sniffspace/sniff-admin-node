const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sequelize } = require('../src/bootstrap/database');
const calendar = require('../src/modules/bookings/bookings.calendar');
const queries = require('../src/modules/bookings/bookings.queries');

test('selected-day status counts use all filtered bookings even when only one visit is displayed', async t => {
  const previous = process.env.BOOKING_CALENDAR_DAY_MAX;
  process.env.BOOKING_CALENDAR_DAY_MAX = '1';
  t.after(() => { if (previous == null) delete process.env.BOOKING_CALENDAR_DAY_MAX; else process.env.BOOKING_CALENDAR_DAY_MAX = previous; queries.forgetDeleted(); });
  let dayQuery;
  t.mock.method(sequelize, 'query', async (sql, { replacements } = {}) => {
    if (!sql.includes('STR_TO_DATE')) return [[], []];
    dayQuery = { sql, replacements };
    if (replacements.day.endsWith('03')) return [[], []];
    return [[{ id: 1, booking_status: '4', day_upcoming: '0', day_completed: '7', day_cancelled: '0' }], []];
  });
  const get = date => calendar.day({ date, state: 'WA', status: ['completed'] });
  const first = (await get('2026-11-02')).data;
  assert.deepEqual(first.status_counts.map(s => [s.key, s.count]), [['upcoming', 0], ['completed', 7], ['cancelled', 0]]);
  assert.equal(first.total, 7);
  assert.equal(first.shown, 1);
  assert.equal(first.truncated, true);
  assert.deepEqual(dayQuery.replacements.statuses, ['4']);
  assert.match(dayQuery.sql, /SUM\(b\.booking_status = '4'\)/);
  const empty = (await get('2026-11-03')).data;
  assert.deepEqual(empty.status_counts.map(s => s.count), [0, 0, 0]);
  assert.equal(empty.total, 0);
});
