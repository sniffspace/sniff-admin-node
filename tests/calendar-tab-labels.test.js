const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sequelize } = require('../src/bootstrap/database');
const calendar = require('../src/modules/bookings/bookings.calendar');
const { calendarMonth } = require('../src/modules/bookings/bookings.validator');

test('calendar tabs name the bookings they count and keep the other choices meaningful after selecting one', async t => {
  const reads = [];
  t.mock.method(sequelize, 'query', async (sql, options) => {
    if (!sql.includes('GROUP BY d')) return [[], []];
    reads.push(options.replacements);
    return [[{ d: '2028-02-29', upcoming: 7, completed: 5, cancelled: 3 }], []];
  });
  const scope = { month: '2028-02', status: ['completed'], state: 'WA', date_from: '2028-02-29', date_to: '2028-02-29' };
  const data = (await calendar.month(scope)).data;
  assert.deepEqual(data.status_tabs.map(t => [t.label, t.count]), [
    ['All bookings', 15], ['Upcoming bookings', 7], ['Completed bookings', 5], ['Cancelled bookings', 3],
  ]);
  assert.equal(reads.length, 1);
  assert.deepEqual(reads[0].statuses, ['1', '3', '4']);
  assert.equal(reads[0].visitFrom, '2028-02-29');
  assert.equal(reads[0].visitEnd, '2028-03-01');
  assert.deepEqual(data.days, [{ date: '2028-02-29', upcoming: 0, completed: 5, cancelled: 0 }]);
  assert.equal(data.weeks.flat().filter(cell => cell && !cell.outside_range).length, 1);
  assert.equal(data.navigation.previous_month, null);
  assert.equal(data.navigation.next_month, null);
  assert.ok(calendarMonth.validate({ month:'2027-02', date_from:'2027-02-29' }).error);
  assert.ok(calendarMonth.validate({ month:'2028-02', date_from:'2028-02-29', date_to:'2028-02-28' }).error);
});
