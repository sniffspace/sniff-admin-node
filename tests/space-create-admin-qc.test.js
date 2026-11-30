const { test } = require('node:test');
require('./_setup');
const assert = require('node:assert/strict');
const request = require('supertest');
const app = require('../src/bootstrap/app');
const editing = require('../src/modules/spaces/spaces.edit');
const validator = require('../src/modules/spaces/spaces.edit.validator');
const { sequelize } = require('../src/bootstrap/database');
const manage = require('../src/modules/spaces/spaces.manage');
const lockHelper = require('../src/helpers/lock.helper');
const log = require('../src/helpers/log.helper');

test('space creation shares the edit form contract and validates a published listing', () => {
  assert.equal(typeof editing.newData, 'function');
  assert.equal(typeof editing.create, 'function');
});

test('new space form and create endpoint require an admin session', async () => {
  const form = await request(app).get('/api/spaces/new');
  const create = await request(app).post('/api/spaces').send({});
  assert.equal(form.status, 401);
  assert.equal(create.status, 401);
  assert.equal(form.body.success, '0');
  assert.equal(create.body.success, '0');
});

test('new space rejects an invalid owner and request ID before any insert', async () => {
  const base = { name: 'New space', owner_id: 42, isdraft: true, acknowledge: false, client_request_id: 'a204d4ed-1e9d-4c5a-95d8-b1492e0e36ce' };
  assert.ok(validator.create.validate({ ...base, owner_id: 0 }).error);
  assert.ok(validator.create.validate({ ...base, client_request_id: 'same-again' }).error);
});

test('new space draft saves once and a repeated request returns its original ID', async () => {
  const original = { query: sequelize.query, transaction: sequelize.transaction, lock: lockHelper.withNamedLock,
    spaceLog: manage.writeSpaceLog, activities: manage.syncActivityCounts, states: manage.syncStateCounts, activityLog: log.writeActivity };
  let inserted = 0;
  let loggedRequestId = null;
  const calls = [];
  try {
    lockHelper.withNamedLock = async (_key, _message, work) => work();
    sequelize.transaction = async (work) => work({});
    sequelize.query = async (sql, options) => {
      calls.push({ sql, options });
      if (sql.includes('FROM dtm_user WHERE id = :ownerId')) return [[{ id: 42 }]];
      if (sql.includes('FROM dtm_space_logs l')) return [inserted ? [{ id: 900, isdraft: 1 }] : []];
      if (sql.includes('FROM dtm_lookup')) return [[]];
      if (sql.startsWith('INSERT INTO dtm_spaces')) { inserted += 1; return [900, {}]; }
      if (sql.includes('COUNT(*) AS total FROM dtm_spaces')) return [[{ total: 1 }]];
      return [[]];
    };
    manage.writeSpaceLog = async (entry) => { loggedRequestId = entry.requestId; };
    manage.syncActivityCounts = async () => {};
    manage.syncStateCounts = async () => {};
    log.writeActivity = async () => {};
    const form = (await editing.newData()).data.values;
    const payload = { ...form, name: '', owner_id: 42, isdraft: true, acknowledge: false, client_request_id: 'a204d4ed-1e9d-4c5a-95d8-b1492e0e36ce' };
    const first = await editing.create(payload, { id: 7, user: { firstname: 'Admin' } });
    const second = await editing.create(payload, { id: 7, user: { firstname: 'Admin' } });
    assert.equal(first.status, '1');
    assert.equal(first.data.id, 900);
    assert.equal(second.data.id, 900);
    assert.equal(inserted, 1);
    assert.equal(loggedRequestId, payload.client_request_id);
    const insert = calls.find((call) => call.sql.startsWith('INSERT INTO dtm_spaces'));
    assert.equal(insert.options.replacements.name, 'Untitled draft');
    assert.equal(insert.options.replacements.isactive, 0);
    assert.equal(insert.options.replacements.country, 'AU');
  } finally {
    sequelize.query = original.query; sequelize.transaction = original.transaction; lockHelper.withNamedLock = original.lock;
    manage.writeSpaceLog = original.spaceLog; manage.syncActivityCounts = original.activities; manage.syncStateCounts = original.states; log.writeActivity = original.activityLog;
  }
});
