const { test } = require('node:test');
require('./_setup');
const assert = require('node:assert/strict');
const { sequelize } = require('../src/bootstrap/database');
const chat = require('../src/modules/chat/chat.helper');
const validator = require('../src/modules/chat/chat.validator');

const paging = { limit: 25, offset: 0, perPage: 25, page: 1, sort: 'last_activity', order: 'desc' };

test('a short first message page has an exact total without counting the same messages twice', async (t) => {
  const queries = [];
  t.mock.method(sequelize, 'query', async (sql) => {
    queries.push(sql);
    if (sql.includes('WHERE id = :id')) return [[{ id: 7, dog_owner_id: 3, space_owner_id: 4 }]];
    if (sql.includes('SELECT m.id')) return [[{ id: 7 }]];
    if (sql.includes('COUNT(*)')) return [[{ total: 2 }]];
    return [[{ id: 12, chat_id: 7, chat_text: 'Second' }, { id: 11, chat_id: 7, chat_text: 'First' }]];
  });
  const page = await chat.messages(7, { limit: 25, includeSpaceTime: false });
  assert.equal(page.data.total, 2);
  assert.deepEqual(page.data.rows.map(row => row.id), [11, 12]);
  assert.equal(page.data.has_more, false);
  assert.equal(queries.length, 2);
  queries.length = 0;
  await chat.messages(7, { limit: 25, beforeId: 40, includeSpaceTime: false });
  assert.equal(queries.some(sql => sql.includes('COUNT(*)')), true);
});

test('the same legacy booking reference resolves separately for each guest and host', async (t) => {
  t.mock.method(sequelize, 'query', async (sql) => {
    if (sql.includes('COUNT(*) AS total FROM')) return [[{ total: 2 }]];
    if (sql.includes('SELECT c.*')) return [[{ id: 1, guest_id: 4, host_id: 5, booking_ref: 77 }, { id: 2, guest_id: 8, host_id: 9, booking_ref: 77 }]];
    if (sql.includes('booking_id IN (:codes)')) return [[
      { id: 202, booking_id: '77', user_id: 8, space_owner_id: 9, space_name: 'Second yard' },
      { id: 101, booking_id: '77', user_id: 4, space_owner_id: 5, space_name: 'First yard' },
    ]];
    return [[]];
  });
  const result = await chat.list({ include_space_time: false }, paging);
  assert.deepEqual(result.rows.map(row => [row.booking_row_id, row.space_name]), [[101, 'First yard'], [202, 'Second yard']]);
});

test('the archive filter applies the displayed status to both the count and page of conversations', async (t) => {
  const calls = [];
  t.mock.method(sequelize, 'query', async (sql) => {
    calls.push(sql);
    return sql.includes('COUNT(*) AS total FROM') ? [[{ total: 1 }]] : [[]];
  });
  for (const [value, condition] of [['yes', /c\.archived <> 0/], ['no', /c\.archived = 0/]]) {
    calls.length = 0;
    await chat.list({ archived: value }, paging);
    assert.equal(calls.length, 2);
    for (const sql of calls) assert.match(sql, condition);
  }
});

test('compact chat lists can skip the booking clock query without changing counts or the returned conversation', async (t) => {
  const calls = [];
  t.mock.method(sequelize, 'query', async (sql) => {
    calls.push(sql);
    if (sql.includes('COUNT(*) AS total FROM')) return [[{ total: 1 }]];
    if (sql.includes('SELECT c.*')) return [[{ id: 1, guest_id: 4, host_id: 5, last_activity: '2026-12-04T00:00:00Z', message_count: 3 }]];
    return [[]];
  });
  assert.equal(validator.list.validate({ include_space_time: 'false' }).value.include_space_time, false);
  assert.equal(validator.messages.validate({ include_space_time: 'false' }).value.include_space_time, false);
  const result = await chat.list({ include_space_time: false }, paging);
  assert.deepEqual(result.rows.map(row => [row.id, row.message_count, row.last_space_time]), [[1, 3, null]]);
  assert.equal(result.total, 1);
  assert.equal(calls.some(sql => sql.includes('b.booking_created_dt')), false);
  await chat.list({}, paging);
  assert.equal(calls.some(sql => sql.includes('b.booking_created_dt')), true);
});
