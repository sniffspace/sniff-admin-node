const { test } = require('node:test');
require('./_setup');
const assert = require('node:assert/strict');
const request = require('supertest');
const app = require('../src/bootstrap/app');
const validator = require('../src/modules/chat/chat.validator');
const chat = require('../src/modules/chat/chat.helper');
const { sequelize } = require('../src/bootstrap/database');
const { identity } = require('../src/services/identity.service');
const session = require('../src/modules/auth/auth.session');
const identityAccess = require('../src/services/identity-access.service');

test('chat routes require an admin session, including a particular conversation export', async () => {
  for (const path of ['/api/chat', '/api/chat/12', '/api/chat/12/export']) {
    const response = await request(app).get(path);
    assert.equal(response.status, 401, path);
    assert.equal(response.body.success, '0');
  }
});

test('chat message editing has the same 2000 character boundary as the app', () => {
  assert.equal(validator.edit.validate({ text: 'A'.repeat(1999) }).error, undefined);
  assert.equal(validator.edit.validate({ text: 'A'.repeat(2000) }).error, undefined);
  assert.ok(validator.edit.validate({ text: 'A'.repeat(2001) }).error);
  assert.ok(validator.edit.validate({ text: '<script>' }).error);
  assert.ok(validator.edit.validate({ text: ' ' }).error);
});

test('chat payload reads legacy text and new app edit/delete stamps', () => {
  assert.deepEqual(chat.parsePayload('Hello'), { text: 'Hello', image: '', edited_at: null, deleted_at: null });
  assert.deepEqual(chat.parsePayload('{"txt":"","img":"","deleted_at":"2026-10-27T00:00:00.000Z"}'),
    { text: '', image: '', edited_at: null, deleted_at: '2026-10-27T00:00:00.000Z' });
});

test('chat CSV contains one conversation, preserves deleted placeholders and prevents formula execution', () => {
  const csv = chat.csvFor([{ id: 9, chat_id: 3, chat_user_id: 4, chat_datetime: '2026-10-27 00:00:00', chat_text: '=1+1', chat_reply_text: '', reply_id: null },
    { id: 10, chat_id: 5, chat_user_id: 6, chat_datetime: '2026-10-27 00:01:00', chat_text: '{"txt":"","img":"","deleted_at":"2026-10-27T00:02:00.000Z"}', chat_reply_text: '', reply_id: null }],
  { guest_id: 4, host_id: 6 });
  assert.match(csv, /'\=1\+1/);
  assert.match(csv, /This message was deleted/);
  assert.match(csv, /"10","5","Host"/);
});

test('CSV date range validates real days, order, and Sydney inclusive boundaries', () => {
  assert.equal(validator.export.validate({ from: '2026-10-04', to: '2026-10-04' }).error, undefined);
  assert.ok(validator.export.validate({ from: '2026-02-30' }).error);
  assert.ok(validator.export.validate({ from: '2026-10-05', to: '2026-10-04' }).error);
  const window = chat.exportWindow({ from: '2026-10-04', to: '2026-10-04' });
  assert.equal(window.params.from_utc, '2026-10-03 14:00:00');
  assert.equal(window.params.to_utc, '2026-10-04 13:00:00');
});

test('chat search checks real identity while names stay masked until reveal', async () => {
  const query = sequelize.query;
  const search = identity.search;
  const lookup = identity.lookup;
  const forList = identity.forList;
  const calls = [];
  const listReads = [];
  try {
    identity.search = async () => ({ ok: true, ids: [44] });
    identity.lookup = async () => { throw new Error('a list never uses the read of a record page'); };
    /* After the code the list reads its people through identity.forList (owner, 4 Dec 2026). */
    identity.forList = async (ids) => { listReads.push(ids); return { ok: true, byId: new Map([[44, { lastname: 'Real' }]]), pending: new Set() }; };
    sequelize.query = async (sql, options) => {
      calls.push({ sql, options });
      if (sql.includes('COUNT(*) AS total FROM')) return [[{ total: 1 }]];
      return [[{ id: 7, guest_id: 44, host_id: 55, guest_firstname: 'Kim', guest_lastname: 'K***',
        host_firstname: 'Alex', host_lastname: 'A***', message_count: 4, thread_count: 2 }]];
    };
    const paging = { page: 1, perPage: 25, limit: 25, offset: 0, sort: 'last_activity', order: 'desc' };
    const masked = await chat.list({ search: 'Real' }, paging, false);
    assert.equal(masked.rows[0].guest.name, 'Kim K***');
    assert.equal(masked.rows[0].thread_count, 2);
    assert.match(calls[0].sql, /GROUP BY dog_owner_id, space_owner_id/);
    assert.match(calls[0].sql, /c\.guest_id IN \(:identity0\)/);
    assert.deepEqual(calls[0].options.replacements.identity0, [44]);
    assert.equal(listReads.length, 0, 'nothing is read before the code');
    const shown = await chat.list({ search: 'Real' }, paging, true);
    assert.equal(shown.rows[0].guest.name, 'Kim Real');
    assert.deepEqual(listReads, [[44, 55]]);
    assert.equal(shown.identity_revealed, true);
    assert.equal(shown.identity_pending, 0);
  } finally { sequelize.query = query; identity.search = search; identity.lookup = lookup; identity.forList = forList; }
});

test('guest and host selector options search only chat participants and remain masked', async () => {
  const query = sequelize.query;
  const search = identity.search;
  const calls = [];
  try {
    identity.search = async () => ({ ok: true, ids: [44] });
    sequelize.query = async (sql, options) => {
      calls.push({ sql, options });
      if (sql.includes('COUNT(*) AS total')) return [[{ total: 1 }]];
      return [[{ id: 44, firstname: 'Kim', lastname: 'K***', email: 'k***@example.com' }]];
    };
    const result = await chat.participantOptions('guests', { search: 'Real', page: 1 }, false);
    assert.equal(result.rows[0].label, 'Kim K***');
    assert.match(calls[0].sql, /m\.dog_owner_id = u\.id/);
    // Owner, 18 Dec 2026: each word carries the people the sign-in index found for it.
    assert.deepEqual(calls[0].options.replacements.people0, [44]);
    assert.match(calls[0].sql, /u\.id IN \(:people0\)/);
    calls.length = 0;
    await chat.participantOptions('hosts', { ids: '44', page: 1 }, false);
    assert.match(calls[0].sql, /m\.space_owner_id = u\.id/);
    assert.equal(calls[0].options.replacements.ids[0], 44);
  } finally { sequelize.query = query; identity.search = search; }
});

test('chat mutation and export require their own permission and an open access-code window', async () => {
  const resolve = session.resolveSession;
  const isRevealed = identityAccess.isRevealed;
  try {
    session.resolveSession = async () => ({ ok: true, authId: 9, admin: { id: 1, permissions: ['chat.view'] }, user: { id: 1 } });
    identityAccess.isRevealed = () => false;
    const exportDenied = await request(app).get('/api/chat/12/export').set('Authorization', 'Bearer test');
    assert.equal(exportDenied.status, 403);
    assert.equal(exportDenied.body.type, 'permission');
    const editDenied = await request(app).put('/api/chat/12/messages/3').set('Authorization', 'Bearer test').send({ text: 'Hello' });
    assert.equal(editDenied.status, 403);
    session.resolveSession = async () => ({ ok: true, authId: 9, admin: { id: 1, permissions: ['chat.view', 'chat.edit', 'chat.export'] }, user: { id: 1 } });
    const closed = await request(app).get('/api/chat/12/export').set('Authorization', 'Bearer test');
    assert.equal(closed.status, 403);
    assert.equal(closed.body.type, 'identity_access_required');
  } finally { session.resolveSession = resolve; identityAccess.isRevealed = isRevealed; }
});
