const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sequelize } = require('../src/bootstrap/database');
const laravel = require('../src/services/laravel.service');
const { identity } = require('../src/services/identity.service');

test('masked host is found by the start, middle or mixed case of a private email', async t => {
  const previous = process.env.LARAVEL_BASE_URL;
  process.env.LARAVEL_BASE_URL = 'http://fixture.invalid';
  identity.forgetSearches();
  t.after(() => {
    if (previous === undefined) delete process.env.LARAVEL_BASE_URL;
    else process.env.LARAVEL_BASE_URL = previous;
    identity.forgetSearches();
  });
  const calls = [];
  const user = { userid: '57', email: 'ubedhost@yopmail.com', lastname: 'Example' };
  t.mock.method(laravel.client, 'postForm', async (path, fields) => {
    calls.push(path);
    if (path === '/api/searchuser') return { ok: true, body: { status: '1', users: fields.searchtext === user.email ? '57' : '' } };
    assert.equal(path, '/api/searchguesthost');
    assert.equal(fields.userids, '');
    return { ok: true, body: { status: '1', users: user.email.includes(fields.searchtext.toLowerCase()) ? [user, user] : [] } };
  });
  t.mock.method(sequelize, 'query', async (_, { replacements }) => [(replacements.ids0 || []).map(id => ({ id }))]);
  for (const term of ['ubedhost', 'UBEDHOST', '%ubedhost%', 'edhos', 'host@yop', user.email]) {
    assert.deepEqual(await identity.search(term, { names: true }), { ok: true, ids: [57], more: false }, term);
  }
  assert.deepEqual((await identity.search('unknown', { names: true })).ids, []);
  assert.equal(calls.filter(path => path === '/api/searchguesthost').length, 5);
});


test('the host picker combines private ID matches, customer roles and active space ownership before pagination', async t => {
  const { forgetRolls } = require('../src/helpers/customer-rule.helper');
  const { options } = require('../src/modules/coupons/coupons.helper');
  const schema = require('../src/modules/coupons/coupons.validator').options;
  forgetRolls();
  t.after(forgetRolls);
  const { value, error } = schema.validate({ search: '%UbEdHoSt%', page: 2 });
  assert.ifError(error);
  assert.equal(value.search, 'UbEdHoSt');
  t.mock.method(identity, 'search', async term => {
    assert.equal(term, value.search);
    return { ok: true, ids: [57] };
  });
  t.mock.method(identity, 'lookup', () => assert.fail('The host picker must keep private details masked'));
  const calls = [];
  t.mock.method(sequelize, 'query', async (sql, { replacements } = {}) => {
    if (sql.includes('FROM dtm_rolls')) return [[{ id: 4 }]];
    calls.push(sql);
    assert.doesNotMatch(sql, /u\.access_level/);
    assert.match(sql, /EXISTS \(SELECT 1 FROM dtm_spaces/);
    assert.match(sql, /u\.id IN \(:people0\)/);
    assert.deepEqual(replacements.people0, [57]);
    assert.deepEqual(replacements.customerRolls, [4]);
    assert.equal(replacements.offset, 25);
    return sql.includes('COUNT(*)') ? [[{ total: 26 }]] : [[{ id: 57, firstname: 'Test', lastname: 'H***', email: 'u***@example.test' }]];
  });
  const answer = await options('hosts', value, false);
  assert.equal(calls.length, 1, 'The final partial page already establishes the exact total');
  assert.equal(answer.total, 26);
  assert.deepEqual(answer.rows, [{ id: 57, label: 'Test H***', detail: 'u***@example.test' }]);
});
