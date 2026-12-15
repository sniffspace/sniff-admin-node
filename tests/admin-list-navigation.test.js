const { test } = require('node:test');
const assert = require('node:assert/strict');
const access = require('../src/services/identity-access.service');

for (const name of ['bookings', 'customers', 'spaces', 'reviews']) {
  test(name + ' includes a complete pagination row even for a partial page', async t => {
    const helper = require('../src/modules/' + name + '/' + name + '.helper');
    const controller = require('../src/modules/' + name + '/' + name + '.controller');
    t.mock.method(access, 'isRevealed', () => false);
    const extra = name === 'bookings' ? { all_count: 31, status_tabs: [{ key: 'upcoming', label: 'Upcoming bookings', count: 26 }] } : {};
    t.mock.method(helper, 'list', async () => ({ rows: [{ id: 18 }], total: 26, page: 2, perPage: 25, ...extra }));
    const res = { status() { return this; }, json(body) { return body; } };
    const body = await controller.list({ admin: { permissions: [name + '.view'] }, validQuery: { page: 2, per_page: 25 } }, res);
    assert.equal(body.data.pagination?.summary, 'Showing 26–26 of 26');
    if (name === 'bookings') {
      assert.equal(body.data.all_count, extra.all_count);
      assert.deepEqual(body.data.status_tabs, extra.status_tabs);
    }
    assert.equal(body.data.pagination.previous_page, 1);
    assert.equal(body.data.pagination.next_page, null);
    assert.deepEqual(body.data.pagination.per_page_options, [10, 25, 50, 100]);
  });
}
