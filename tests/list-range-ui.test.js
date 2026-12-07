const { test } = require('node:test');
const assert = require('node:assert/strict');
const response = require('../src/helpers/response.helper');

test('the API supplies the text, page links and allowed sizes without a second count query', () => {
  const res = { status() { return this; }, json(body) { return body.data; } };
  const get = (page, total, rows = [{}]) => response.success(res, 'Rows', 'rows', { rows, page, per_page: 25, total }).pagination;
  assert.equal(get(1, 26).summary, 'Showing 1–1 of 26');
  assert.deepEqual(get(1, 0, []).pages, [1]);
  assert.equal(get(1, 0, []).summary, '0 records');
  assert.equal(get(1, 26).previous_page, null);
  assert.equal(get(1, 26).next_page, 2);
  assert.equal(get(2, 26).next_page, null);
  assert.equal(get(5, 26, []).previous_page, 2);
  assert.equal(get(5, 26, []).summary, 'No rows on this page · 26 records');
  assert.deepEqual(get(10, 10000).pages, [1, null, 9, 10, 11, null, 400]);
  assert.deepEqual(get(1, 200).per_page_options, [10, 25, 50, 100]);
});

test('list responses publish the actual returned range, including short and empty pages', () => {
  const res = { status() { return this; }, json(body) { return body.data; } };
  const rows = [{ id: 51 }, { id: 52 }];
  const page = { rows, page: 3, perPage: 25, total: 52, total_is_capped: true };
  assert.deepEqual(response.list(res, 'Rows', 'rows', page).range, { from: 51, to: 52 });
  assert.deepEqual(response.list(res, 'Rows', 'rows', { ...page, rows: [] }).range, { from: 0, to: 0 });
  const cursor = { ...page, per_page: 25, total_pages: 3, has_more: true, next_before_id: 51 };
  assert.equal(response.success(res, 'Messages', 'chat_messages', cursor).range, undefined);
});
