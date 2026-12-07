const { test } = require('node:test');
const assert = require('node:assert/strict');
const queries = require('../src/modules/dashboard/dashboard.queries');
const dashboard = require('../src/modules/dashboard/dashboard.helper');

test('monthly charts use the recorded cents, distinguish a missing rate and preserve fractional percentages', async t => {
  dashboard.clearCache();
  t.mock.method(queries, 'incomeByMonth', async () => [{ month: 3, bookings: 4, commission_cents: 1255, sales_cents: 10000 }]);
  t.mock.method(queries, 'incomeYears', async () => ({ first: 2025, last: 2026 }));
  const data = await dashboard.income({ year: 2026 });
  assert.equal(data.chart_months[2].commission_cents, 1255);
  assert.equal(data.chart_months[2].commission_share, 12.55);
  assert.equal(data.chart_months[2].average_cents, 2500);
  assert.equal(data.chart_months[0].commission_share, null);
  assert.equal(data.chart_months[0].average_cents, null);
});

test('the map keeps exact scope, groups equivalent state spellings and counts unmapped spaces separately', async t => {
  dashboard.clearCache();
  t.mock.method(queries, 'activityByPlace', async ({ stateSpellings }) => {
    assert.deepEqual(stateSpellings, ['nsw', 'new south wales']);
    return [
      { postcode: '2000', suburb: 'Sydney', state: 'NSW', spaces: 2, bookings: 1 },
      { postcode: '2000', suburb: ' SYDNEY ', state: 'New South Wales', spaces: 1, bookings: 1 },
      { postcode: '2000', suburb: 'Unknown suburb', state: 'NSW', spaces: 1, bookings: 2 },
    ];
  });
  t.mock.method(queries, 'postcodes', async postcodes => {
    assert.deepEqual(postcodes, ['2000']);
    return [{ postcode: '2000', location: 'Sydney', state: 'NSW', latitude: -33.9, longitude: 151.2 }];
  });
  const { layers } = await dashboard.activityMap({ period: 'custom', from: '2026-07-01', to: '2026-07-31', state: 'NSW' });
  assert.deepEqual(layers.map(row => [row.key, row.total, row.missing, row.points[0].count]), [
    ['spaces', 4, 1, 3],
  ]);
  assert.ok(layers.every(row => row.points.length === 1 && row.points[0].latitude === -33.9 && row.points[0].longitude === 151.2));
  assert.deepEqual(layers[0].top_locations, [{ id: '2000|sydney|NSW', label: 'Sydney', count: 3 }]);
  assert.equal(layers[0].mapped, 3);
  assert.equal(layers[0].location_count, 1);
  assert.equal(layers[0].regions[0].count, 3);
  assert.ok(!Object.hasOwn(layers[0].points[0], 'bookings'));
  assert.ok(layers.every(layer => !Object.hasOwn(layer.points[0], 'dogs')));
  assert.deepEqual(layers[0].bounds, { north: -33.9, south: -33.9, east: 151.2, west: 151.2 });
});

test('public coordinates for Australian island postcodes survive the viewport and missing coordinate values stay unlocated', async t => {
  dashboard.clearCache();
  t.mock.method(queries, 'activityByPlace', async () => [
    { postcode: '2898', suburb: 'Lord Howe Island', state: 'NSW', spaces: 1, bookings: 0 },
    { postcode: '2222', suburb: 'No coordinate', state: 'NSW', spaces: 2, bookings: 0 },
  ]);
  t.mock.method(queries, 'postcodes', async () => [
    { postcode: '2898', location: 'Lord Howe Island', state: 'NSW', latitude: -31.55, longitude: 159.08 },
    { postcode: '2222', location: 'No coordinate', state: 'NSW', latitude: '', longitude: null },
  ]);
  const { layers } = await dashboard.activityMap({ period: 'this_month' });
  assert.equal(layers[0].mapped, 1);
  assert.equal(layers[0].missing, 2);
  assert.equal(layers[0].points[0].label, 'Lord Howe Island · NSW · 2898');
});

test('a missing postcode resolves only for an unambiguous matching locality and state', async t => {
  dashboard.clearCache();
  t.mock.method(queries, 'activityByPlace', async () => [
    { postcode: '', suburb: 'Unique', state: 'Victoria', spaces: 2, bookings: 0 },
    { postcode: null, suburb: 'Duplicate', state: 'VIC', spaces: 3, bookings: 0 },
  ]);
  t.mock.method(queries, 'postcodes', async () => [
    { postcode: '3111', location: 'UNIQUE', state: 'VIC', latitude: -38, longitude: 145 },
    { postcode: '3221', location: 'Duplicate', state: 'VIC', latitude: -38, longitude: 146 },
    { postcode: '3222', location: 'Duplicate', state: 'VIC', latitude: -39, longitude: 147 },
  ]);
  const { layers } = await dashboard.activityMap({ period: 'this_month' });
  assert.equal(layers[0].mapped, 2);
  assert.equal(layers[0].missing, 3);
  assert.equal(layers[0].points[0].suburb, 'Unique');
});
