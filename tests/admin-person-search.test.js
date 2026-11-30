const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sequelize } = require('../src/bootstrap/database');
const laravel = require('../src/services/laravel.service');
const { identity } = require('../src/services/identity.service');

test('partial first name and encrypted surname identify only the same person in any case or order', async (t) => {
  const previous = process.env.LARAVEL_BASE_URL;
  process.env.LARAVEL_BASE_URL = 'http://fixture.invalid';
  t.after(() => { if (previous === undefined) delete process.env.LARAVEL_BASE_URL; else process.env.LARAVEL_BASE_URL = previous; identity.forgetSearches(); });
  t.mock.method(laravel, 'searchUserFragments', async value => ({ ok: true, ids: value === 'guest' ? [7, 8] : [] }));
  const people = [{ id: 7, name: 'Ubed' }, { id: 8, name: 'Other' }, { id: 9, name: 'Ubed' }];
  t.mock.method(sequelize, 'query', async (sql, { replacements }) => {
    assert.match(sql, / AND /);
    const keys = Object.keys(replacements).filter(k => k.startsWith('part'));
    assert.equal(keys.length, 2);
    return [people.filter(person => keys.every(key => person.name.toLowerCase().includes(replacements[key].slice(1,-1)) || (replacements[key.replace('part','ids')] || []).includes(person.id)))];
  });
  for (const input of ['uBE   gUeSt','GUEST UBE','Ube Guest']) {
    assert.deepEqual((await identity.search(input, { names: true })).ids, [7]);
  }
});
