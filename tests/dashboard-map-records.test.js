const { test } = require('node:test');
const assert = require('node:assert/strict');
const { groupSites, records, record } = require('../src/modules/dashboard/dashboard.map');
const queries = require('../src/modules/dashboard/dashboard.queries');
const { clearCache } = require('../src/modules/dashboard/dashboard.helper');
const { mapRecords: schema } = require('../src/modules/dashboard/dashboard.validator');

test('the map accepts only spaces, including for an administrator with dog access', async t => {
  clearCache();
  t.after(clearCache);
  t.mock.method(queries, 'mapSites', async () => []);
  t.mock.method(queries, 'mapRecords', async () => ({ rows: [], total: 0, page: 1 }));
  const answer = await records({ period: 'this_month' }, ['spaces.view', 'bookings.view', 'dogs.view'], false);
  assert.deepEqual(answer.layers.map(layer => layer.key), ['spaces']);
  assert.ok(schema.validate({ layer: 'bookings' }).error);
  assert.ok(schema.validate({ layer: 'dogs' }).error);
});

test('uses each saved property position and shares a pin only for identical coordinates', () => {
  const rows = [
    { site_id: 1, name: 'East park', latitude: '-33.1', longitude: '151.3', count: 2 },
    { site_id: 2, name: 'West park', latitude: '-33.1001', longitude: '151.3', count: 1 },
    { site_id: 3, name: 'Shared gate', latitude: '-33.1000', longitude: '151.3000', count: 4 },
    { site_id: 4, name: 'No location', latitude: null, longitude: 151, count: 3 },
    { site_id: 5, name: 'Invalid', latitude: 95, longitude: 210, count: 1 },
  ];
  const result = groupSites(rows);
  assert.equal(result.pins.length, 2);
  assert.equal(result.missing, 4);
  assert.equal(result.total, 11);
  assert.equal(result.mapped, 7);
  assert.equal(result.pins[0].count, 6);
  assert.equal(result.pins[0].latitude, -33.1);
  assert.equal(result.pinForSite.get(3), 1);
  assert.equal(result.pins[1].label, 'West park');
});

test('uses only the listing address and preserves its saved street and locality', () => {
  const parts = { record_id: 8, site_id: 8, name: 'Wattle', flatNumber: '2', streetNumber: '7', streetName: 'Example',
    streetType: 'Road', suburb: 'Sydney', state: 'NSW', postcode: '2000' };
  const item = record(parts, new Map([[8, 8]]));
  assert.equal(item.address, '2/7 Example Road, Sydney NSW 2000');
  assert.equal(item.address_label, 'Space address');
  assert.equal(item.href, '/spaces/8');
  assert.equal(record({ ...parts, street: '7 Example Road, Sydney NSW 2000' }, new Map()).address, '7 Example Road, Sydney NSW 2000');
  assert.equal(record({ suburb: 'Sydney' }, new Map()).address, null);
});

test('reuses current space coordinates across reporting dates and keeps each address read gated', async t => {
  clearCache();
  t.after(clearCache);
  const dates = { period: 'custom', from: '2026-07-01', to: '2026-07-31', state: 'NSW' };
  const rights = ['spaces.view', 'bookings.view'];
  const sites = t.mock.method(queries, 'mapSites', async () => [{ site_id: 8, latitude: -33, longitude: 151, name: 'Wattle', count: 1 }]);
  const page = t.mock.method(queries, 'mapRecords', async () => ({ rows: [], total: 0, page: 1 }));
  const first = await records(dates, rights, false);
  assert.equal(first.layer, 'spaces');
  assert.equal(first.coverage, '1 of 1 space mapped');
  await records({ period: 'this_month', state: 'NSW', pin: 8 }, rights, true);
  assert.equal(sites.mock.callCount(), 1);
  assert.deepEqual(sites.mock.calls[0].arguments[0].stateSpellings, ['nsw', 'new south wales']);
  assert.equal(page.mock.calls[0].arguments[0].revealed, false);
  assert.equal(page.mock.calls[1].arguments[0].revealed, true);
  assert.deepEqual(page.mock.calls[1].arguments[0].ids, [8]);
  assert.equal((await records({ ...dates, pin: 99 }, rights, false)).total, 0);
  assert.equal(page.mock.callCount(), 2);
});

test('validates map pagination, real date ranges, location selection and search limits', () => {
  for (const args of [{ page: 0 }, { per_page: 11 }, { pin: 1, unlocated: '1' }, { search: 'x'.repeat(101) },
    { layer: 'unknown' }, { period: 'custom', from: '2026-02-30', to: '2026-03-02' }]) assert.ok(schema.validate(args).error);
  for (const length of [99, 100]) assert.equal(schema.validate({ search: 'x'.repeat(length), per_page: 10, page: 1 }).error, undefined);
});

test('booking-only or dog-only roles cannot read space pins or address records', async t => {
  clearCache();
  t.after(clearCache);
  const sites = t.mock.method(queries, 'mapSites', async () => []);
  const page = t.mock.method(queries, 'mapRecords', async () => ({ total: 0, rows: [], page: 1 }));
  for (const rights of [[], ['bookings.view'], ['dogs.view']]) {
    assert.deepEqual(await records({}, rights, true), { layers: [], pins: [], rows: [] });
    assert.equal(await records({ layer: 'spaces' }, rights, true), null);
  }
  assert.equal(await records({ layer: 'bookings' }, ['spaces.view', 'bookings.view'], true), null);
  assert.equal(sites.mock.callCount(), 0);
  assert.equal(page.mock.callCount(), 0);
});
