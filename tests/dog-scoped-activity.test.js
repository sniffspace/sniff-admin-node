const { test } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const app = require('../src/bootstrap/app');
const { sequelize } = require('../src/bootstrap/database');
const session = require('../src/modules/auth/auth.session');
const access = require('../src/services/identity-access.service');

test('a dog activity page requires permission, validates paging and gates stored summaries', async t => {
  let permissions = [], revealed = false;
  const resolve = t.mock.method(session, 'resolveSession', async () => ({ ok: true, authId: 18, user: { id: 3 }, admin: { id: 3, permissions } }));
  t.mock.method(access, 'isRevealed', () => revealed);
  const read = t.mock.method(sequelize, 'query', async (sql, { replacements }) => {
    assert.match(sql, /WHERE dog_id = :id/g);
    if (replacements.id === 11) return [[]];
    assert.deepEqual(replacements, { id: 10, size: 10, offset: 0 });
    return [[{ id: 8, n: 1, action: 'UPDATE', actor_role: 'owner', summary: 'Private test note', createdAt: '2026-07-01 00:00:00',
      changes: { old: { breed: 'One', name: 'Same' }, new: { breed: 'Two', name: 'Same' } } }]];
  });
  const page = (id, params = {}) => request(app).get('/api/dogs/' + id + '/history').query({ per_page: 10, ...params }).set('Authorization', 'Bearer test');
  assert.equal((await request(app).get('/api/dogs/10/history')).status, 401);
  assert.equal(resolve.mock.callCount(), 0);
  assert.equal((await page(10)).status, 403);
  permissions = ['dogs.view'];
  assert.equal((await page(10, { page: 0 })).status, 400);
  assert.equal(read.mock.callCount(), 0);
  assert.equal((await page(11)).status, 404);
  const masked = (await page(10)).body.data;
  assert.equal(masked.total, 1);
  assert.equal(masked.pagination.summary, "Showing 1–1 of 1");
  assert.equal(masked.pagination.per_page, 10);
  assert.equal(masked.rows[0].summary, null);
  assert.deepEqual(masked.rows[0].changed, ['Breed']);
  revealed = true;
  assert.equal((await page(10)).body.data.rows[0].summary, 'Private test note');
  revealed = false;
  assert.equal((await page(10)).body.data.rows[0].summary, null);
});
