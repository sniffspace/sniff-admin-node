// A space's history says what changed in words an admin can read: no stored JSON, no option numbers.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sequelize } = require('../src/bootstrap/database');
const { queries } = require('../src/modules/spaces/spaces.queries');
const history = require('../src/modules/spaces/spaces.history');

const NAMES = new Map([[38, 'Chase'], [39, 'Fetch'], [44, 'Pet shower']]);
const week = (over = {}) => {
  const days = { Monday: [['07:00 AM', '05:30 PM']], Tuesday: [['07:00 AM', '05:30 PM']], Sunday: [], ...over };
  const side = (i) => Object.fromEntries(Object.entries(days).map(([day, list]) => [day, list.map((times) => times[i])]));
  return { start_time: side(0), end_time: side(1) };
};
const said = (before, after) => history.changesOf([{ old: before, new: after }], null, NAMES).map((c) => [c.label, c.from, c.to]);

test('opening hours are one change per day that differs, whether stored as JSON or as text', () => {
  const before = week();
  const after = week({ Monday: [], Tuesday: [['7:00 am', '05:30 PM']], Sunday: [['9:00 AM', '12:00 PM'], ['1:00 PM', '5:00 PM']] });
  const expected = [['Monday', '7:00 AM to 5:30 PM', 'Closed'], ['Sunday', 'Closed', '9:00 AM to 12:00 PM, 1:00 PM to 5:00 PM']];
  assert.deepEqual(said({ working_hours: before }, { working_hours: after }), expected, 'Tuesday is the same time written another way');
  assert.deepEqual(said({ working_hours: JSON.stringify(before) }, { working_hours: JSON.stringify(after) }), expected);
  assert.deepEqual(history.changesOf({ new: { working_hours: before } }).slice(0, 1).map((c) => [c.label, c.from, c.to]), [['Monday', null, '7:00 AM to 5:30 PM']], 'a first calendar says its days too');
});

test('blocked dates are listed in words, each entry on its own', () => {
  const day = { order: 0, allday: '1', specialdate: '2027-01-26', mark_as_close: 1, issingleday: 1 };
  const weekly = { allday: '2', specialdate: '2027-02-05', mark_as_close: 0, issingleday: 1, start_time: '09:00 AM', end_time: '11:00 AM' };
  const range = { allday: '1', specialdate: '2027-03-10', start_date: '2027-03-10', end_date: '2027-03-12', issingleday: 0, mark_as_close: 1 };
  const [change] = history.changesOf([{ old: { special_working_hours: [day] }, new: { special_working_hours: JSON.stringify([day, weekly, range]) } }]);
  assert.equal(change.label, 'Blocked dates');
  assert.deepEqual(change.from_list, ['26/01/2027 · whole day']);
  assert.deepEqual(change.to_list, ['26/01/2027 · whole day', 'Every Friday from 05/02/2027 · 9:00 AM to 11:00 AM', '10/03/2027 to 12/03/2027 · whole day']);
  assert.equal(change.from, '26/01/2027 · whole day');
});

test('choices are named, whatever shape their numbers are stored in; the same choices in another order are no change', () => {
  const [sizes, activities] = history.changesOf([{ old: { dog_size: '1,3', activities: '[38]' }, new: { dog_size: '1,2', activities: '["38","39",99]' } }], null, NAMES);
  assert.deepEqual([sizes.label, sizes.from_list, sizes.to_list], ['Dog sizes welcome', ['Small (2-7kg)', 'Intermediate (12-27kg)'], ['Small (2-7kg)', 'Medium (8-11kg)']]);
  assert.deepEqual([activities.from_list, activities.to_list], [['Chase'], ['Chase', 'Fetch', 'Choice 99']]);
  assert.deepEqual(said({ dog_size: '1,3', activities: '38,39' }, { dog_size: '3,1', activities: '[39,38]' }), []);
  assert.deepEqual(said({ dog_size: '1', dogsize: '1' }, { dog_size: '2', dogsize: '2' }).length, 1, 'the old copy of the column is not a second change');
});

test('units, times and yes or no answers read as on the form', () => {
  assert.deepEqual(
    said(
      { spacesizeunit: '1', timeperbooking: '1.0', gap_between_bookings: 15, fencingheight: 4, propertypeople: 0, space_rules: '["No smoking"]' },
      { spacesizeunit: '2', timeperbooking: '0.5', gap_between_bookings: 30, fencingheight: 5, propertypeople: 1, space_rules: '["No smoking","Close the gate"]' },
    ),
    [
      ['Size unit', 'Square metre(s)', 'Acre(s)'],
      ['Max time per booking', '1 hour', '30 min'],
      ['Time between two bookings', '15 min', '30 min'],
      ['Fence height', '4 feet', '5 feet'],
      ['People on the property', 'No', 'Yes'],
      ['Space rules', 'No smoking', 'No smoking, Close the gate'],
    ],
  );
});

test('photos are one change that says what happened, not lists of addresses', () => {
  const a = 'https://cdn.example/a.jpg';
  const b = 'https://cdn.example/b.jpg';
  const c = 'https://cdn.example/c.jpg';
  const row = (list) => ({ photourls: JSON.stringify(list), photourls_aws: JSON.stringify(list), photothumb: JSON.stringify(list), photothumb_aws: JSON.stringify(list) });
  assert.deepEqual(said(row([a, b]), row([c, a])), [['Photos', '2 photos', '2 photos · 1 added · 1 removed · new cover photo']]);
  assert.deepEqual(said(row([a, b, c]), row([a, c, b])), [['Photos', '3 photos', '3 photos · new order']]);
});

test('an edit to a long text keeps the part that changed', () => {
  const start = 'Lots of room to run. '.repeat(40);
  const [change] = history.changesOf([{ old: { longdesc: `${start}Old end` }, new: { longdesc: `${start}New end` } }]);
  assert.ok(change.from.endsWith('Old end') && change.to.endsWith('New end'));
});

test('names are read once, and only when an entry on the page has choices to name', async (t) => {
  let entries = [{ id: 1, action: 'UPDATE', changes: JSON.stringify([{ old: { name: 'A' }, new: { name: 'B' } }]) }];
  t.mock.method(sequelize, 'query', async (sql) => (sql.includes('FROM dtm_spaces') ? [[{ id: 565, space_id: 300565 }]] : sql.includes('COUNT(*)') ? [[{ n: 1 }]] : [entries]));
  const lookups = t.mock.method(queries, 'lookups', async () => [{ id: 38, lookupvalue: ' Chase ' }]);
  const read = async () => (await history.list(565, { page: 1, per_page: 25, source: 'app' }, false)).data.rows;
  await read();
  assert.equal(lookups.mock.callCount(), 0);
  const edit = JSON.stringify([{ old: { amenities: '[]' }, new: { amenities: '[38]' } }]);
  entries = [{ id: 2, action: 'UPDATE', changes: edit }, { id: 3, action: 'UPDATE', changes: edit }];
  const rows = await read();
  assert.deepEqual(rows[0].changes[0].to_list, ['Chase']);
  assert.equal(lookups.mock.callCount(), 1);
  lookups.mock.mockImplementation(async () => { throw new Error('down'); });
  assert.deepEqual((await read())[0].changes[0].to_list, ['Choice 38'], 'the history still opens when the names cannot be read');
});
