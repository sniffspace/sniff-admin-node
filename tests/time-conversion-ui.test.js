const { test } = require('node:test');
const assert = require('node:assert/strict');
require('./_setup');
const request = require('supertest');
const app = require('../src/bootstrap/app');
const auth = require('../src/modules/auth/auth.session');

test('time conversion returns complete local, Australian and UTC dates to the signed-in operator', async t => {
  t.mock.method(auth, 'resolveSession', async () => ({ ok: true, authId: 5, admin: { id: 5, permissions: [] }, user: { id: 5 } }));
  const query = { instant: '2026-10-23T22:15:00.000Z', computer_zone: 'Asia/Kolkata' };
  const get = q => request(app).get('/api/time-conversions').set('Authorization', 'Bearer fixture').query(q);
  assert.equal((await request(app).get('/api/time-conversions').query(query)).status, 401);
  const result = await get(query);
  assert.equal(result.status, 200);
  assert.equal(result.body.success, '1');
  const { rows } = result.body.data;
  assert.equal(rows.length, 10);
  assert.deepEqual(rows[0], { kind: 'computer', code: 'GMT+5:30', note: 'Your computer', time: '3:45:00 am', date: '24 Oct 2026' });
  assert.equal(rows.at(-1).date, '23 Oct 2026');
  assert.equal(rows.find(r => r.code === 'NSW').time, '9:15:00 am');
  const winter = await get({ ...query, instant:'2026-06-01T00:00:00.000Z', space_zone:'Australia/Perth' });
  assert.equal(winter.body.data.rows.find(r => r.code === 'NSW').time, '10:00:00 am');
  assert.match(winter.body.data.rows.find(r => r.code === 'WA').note, /this space/);
  for (const bad of [{ ...query, instant: 'yesterday' }, { ...query, computer_zone: 'Unknown/Zone' }, { ...query, space_zone: 'x'.repeat(81) }]) {
    assert.equal((await get(bad)).status, 400);
  }
});
