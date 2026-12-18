const { test } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

test('booking number resolves linked dogs and combines with the existing filters', async t => {
  t.mock.method(require('../src/services/identity.service').identity, 'search', async () => ({ ok: true, ids: [] }));
  const { searchFiltersFor } = require('../src/modules/dogs/dogs.helper');
  const { queries, buildWhere } = require('../src/modules/dogs/dogs.queries');
  const original = queries.bookingDogIds;
  try {
    const seen = [];
    queries.bookingDogIds = async (code) => { seen.push(code); return [248, 249]; };
    const { filters } = await searchFiltersFor({ search: '500185B', status: 'active' }, false);
    assert.deepEqual(seen, ['500185B']);
    assert.deepEqual(filters.booking_dog_ids, [248, 249]);
    const where = buildWhere(filters);
    assert.match(where.sql, /d\.isactive = 1/);
    assert.match(where.sql, /d\.id IN \(:bookingDogIds\)/);
    assert.deepEqual(where.params.bookingDogIds, [248, 249]);
  } finally { queries.bookingDogIds = original; }
});

test('an unmatched booking number cannot broaden the dog search', async t => {
  t.mock.method(require('../src/services/identity.service').identity, 'search', async () => ({ ok: true, ids: [] }));
  const { searchFiltersFor } = require('../src/modules/dogs/dogs.helper');
  const { queries, buildWhere } = require('../src/modules/dogs/dogs.queries');
  const original = queries.bookingDogIds;
  try {
    queries.bookingDogIds = async () => [];
    const { filters } = await searchFiltersFor({ search: '500185B' }, false);
    assert.doesNotMatch(buildWhere(filters).sql, /bookingDogIds/);
  } finally { queries.bookingDogIds = original; }
});

test('booking lookup matches code fragments through booking-dog links without a row cap', async () => {
  const { queries } = require('../src/modules/dogs/dogs.queries');
  const { sequelize } = require('../src/bootstrap/database');
  const original = sequelize.query;
  const seen = [];
  try {
    sequelize.query = async (sql, options) => {
      seen.push({ sql, options });
      return sql.includes('FROM dtm_booking_dog') ? [[{ dog_id: 248 }, { dog_id: 249 }]] : [[{ id: 81 }]];
    };
    assert.deepEqual(await queries.bookingDogIds('500185B'), [248, 249]);
    assert.equal(seen[0].options.replacements.bookingCode, '%500185B%');
    assert.match(seen[0].sql, /b\.booking_id LIKE :bookingCode/);
    assert.match(seen[0].sql, /b\.id = bd\.booking_id/);
    assert.doesNotMatch(seen[0].sql, /LIMIT 20/);
  } finally { sequelize.query = original; }
});

test('dog upload rejects spoofed or oversized files and cleanup sees the app photo keys', async () => {
  const photo = require('../src/modules/dogs/dogs.photo');
  const s3 = require('../src/services/s3.service');
  assert.equal(photo.allowed({ originalname: 'dog.php.jpg', mimetype: 'image/jpeg' }), false);
  assert.equal(photo.allowed({ originalname: 'dog.jpg', mimetype: 'application/pdf' }), false);
  assert.equal(photo.allowed({ originalname: 'dog.webp', mimetype: 'image/webp' }), true);
  assert.equal((await photo.upload(1, { originalname: 'dog.jpg', mimetype: 'application/pdf', buffer: Buffer.alloc(4) })).code, 400);
  assert.equal((await photo.upload(1, { originalname: 'dog.jpg', mimetype: 'image/jpeg', buffer: Buffer.alloc(photo.MAX_BYTES + 1) })).code, 400);
  assert.deepEqual(s3.collectUrls(JSON.stringify({ image_main_url: 'https://example.test/main.jpg', image_thumb_medium: 'https://example.test/thumb.jpg' })),
    ['https://example.test/main.jpg', 'https://example.test/thumb.jpg']);
});

test('dog photo is validated and saved with the form in the app image format; old owner photo is cleaned after commit', async () => {
  const { edit } = require('../src/modules/dogs/dogs.status');
  const { sequelize } = require('../src/bootstrap/database');
  const s3 = require('../src/services/s3.service');
  const log = require('../src/helpers/log.helper');
  const old = { query: sequelize.query, transaction: sequelize.transaction, put: s3.putPhotos, del: s3.deletePhotos, activity: log.writeActivity };
  const calls = [];
  const photo = { originalname: 'dog.png', mimetype: 'image/png', buffer: await require('sharp')({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } }).png().toBuffer() };
  try {
    sequelize.query = async (sql, opts) => {
      calls.push({ sql, opts });
      if (sql.includes('SELECT id, userid, dog_image_url FROM dtm_dogs')) return [[{ id: 9, userid: 42, dog_image_url: '{"image_main_url":"old-main","image_thumb_medium":"old-thumb"}' }]];
      if (sql.startsWith('SELECT * FROM dtm_dogs')) return [[{ id: 9, userid: 42, name: 'Rex', dog_image_url: '{"image_main_url":"old-main","image_thumb_medium":"old-thumb"}' }]];
      return [[], {}];
    };
    sequelize.transaction = async (fn) => fn({});
    s3.putPhotos = async (items) => { calls.push({ items }); return { urls: ['https://bucket.test/42/dog/main.jpg', 'https://bucket.test/42/dog/thumb.jpg'] }; };
    s3.deletePhotos = async (value, prefix) => { calls.push({ deleted: value, prefix }); return { removed: [] }; };
    log.writeActivity = async () => true;
    const result = await edit(9, { name: 'Rex' }, { id: 1, user: { id: 1 } }, photo);
    assert.equal(result.status, '1');
    assert.equal(calls.find((c) => c.items).items.length, 2);
    const update = calls.find((c) => c.sql?.startsWith('UPDATE dtm_dogs'));
    assert.match(update.sql, /dog_image_url = :dog_image_url/);
    assert.deepEqual(JSON.parse(update.opts.replacements.dog_image_url), { image_main_url: 'https://bucket.test/42/dog/main.jpg', image_thumb_medium: 'https://bucket.test/42/dog/thumb.jpg' });
    assert.equal(calls.find((c) => c.prefix)?.prefix, '42/dog');
    const beforeFailure = calls.length;
    const rejected = await edit(9, { name: 'R'.repeat(16) }, { id: 1, user: { id: 1 } }, photo);
    assert.equal(rejected.status, '0');
    assert.equal(calls.slice(beforeFailure).some((c) => c.deleted?.some((value) => value.includes('https://bucket.test/42/dog/main.jpg'))), true);
    const invalid = await edit(9, { name: 'Rex' }, { id: 1, user: { id: 1 } }, { ...photo, buffer: Buffer.from('not an image') });
    assert.equal(invalid.code, 400);
  } finally {
    sequelize.query = old.query; sequelize.transaction = old.transaction; s3.putPhotos = old.put; s3.deletePhotos = old.del; log.writeActivity = old.activity;
  }
});

test('dog filters combine with bound values and use a stable indexed ID order', () => {
  const { buildWhere, orderBy } = require('../src/modules/dogs/dogs.queries');
  const f = buildWhere({ owner_id: 42, status: 'active', vaccination: 'expired', search: 'Rex%_' });
  assert.match(f.sql, /d\.userid = :ownerId/);
  assert.match(f.sql, /d\.isactive = 1/);
  assert.match(f.sql, /d\.vaccinationdate </);
  assert.match(f.sql, /d\.name LIKE :namePart/);
  assert.equal(f.params.ownerId, 42);
  assert.equal(f.params.namePart, '%Rex\\%\\_%');
  assert.equal(f.sql.includes('Rex'), false);
  assert.equal(orderBy({ sort: 'id', order: 'desc' }), 'd.id DESC');
  // Owner, 3 Dec 2026: a dog with no breed goes last whichever way the column is sorted (was first going up).
  assert.equal(orderBy({ sort: 'breed', order: 'asc' }), "(d.breed IS NULL OR TRIM(d.breed) = '') ASC, d.breed ASC, d.id ASC");
  assert.match(orderBy({ sort: 'status', order: 'desc' }), /CASE WHEN d\.draft = 1/);
  assert.match(orderBy({ sort: 'status', order: 'desc' }), /d\.id DESC$/);
});

test('dog search finds the owner by ID or first name, with real identity matches gated', async () => {
  const { buildWhere } = require('../src/modules/dogs/dogs.queries');
  const { searchFiltersFor } = require('../src/modules/dogs/dogs.helper');
  const { identity } = require('../src/services/identity.service');
  const oldSearch = identity.search;
  let searches = 0;
  try {
    identity.search = async () => { searches += 1; return { ok: true, ids: [42] }; };
    const hidden = await searchFiltersFor({ search: 'Smith' }, false);
    assert.equal(searches, 1, 'CHANGE-2831 (owner 2026-10-26): the real surname IS searched while masked; only what is shown stays masked');
    const hiddenSql = buildWhere(hidden.filters);
    assert.match(hiddenSql.sql, /owner_search\.firstname LIKE :namePart/);
    assert.match(hiddenSql.sql, /ownerIdentityIds/);
    assert.equal(hiddenSql.params.namePart, '%Smith%');
    const numeric = buildWhere({ search: '990000805' });
    assert.match(numeric.sql, /d\.userid = :searchId/);
    assert.doesNotMatch(numeric.sql, /d\.name LIKE/, 'numeric ID search should avoid a full name scan');
    assert.equal(numeric.params.idPart, '%990000805%');
    assert.equal(numeric.params.searchId, 990000805);
    const revealed = await searchFiltersFor({ search: 'Smith' }, true);
    assert.equal(searches, 2);
    const revealedSql = buildWhere(revealed.filters);
    assert.match(revealedSql.sql, /d\.userid IN \(:ownerIdentityIds\)/);
    assert.deepEqual(revealedSql.params.ownerIdentityIds, [42]);
    const fullName = await searchFiltersFor({ search: 'ubed Guest' }, true);
    const fullNameSql = buildWhere(fullName.filters);
    assert.match(fullNameSql.sql, /ownerWord0/);
    assert.match(fullNameSql.sql, /ownerWord1/);
    assert.deepEqual(fullNameSql.params.ownerWordIds1, [42]);
    const maskedFullName = await searchFiltersFor({ search: 'ubed Guest' }, false);
    assert.equal(maskedFullName.filters.owner_words.length, 2, 'CHANGE-2831: every word is searched in the real fields too while masked');
    assert.equal(maskedFullName.notice, null);
  } finally { identity.search = oldSearch; }
});

test('dog owner details stay masked until the existing identity gate is open', async () => {
  const { shapeOwner } = require('../src/modules/dogs/dogs.helper');
  const row = { userid: 42, firstname: 'Jo', masked_lastname: 'S***', masked_email: 'j***@example.com', masked_mobile: '04***123' };
  const secret = { ok: true, byId: new Map([[42, { lastname: 'Smith', email: 'jo@example.com', mobile: '0411111123' }]]) };
  assert.deepEqual(shapeOwner(row, null, false), { id: 42, firstname: 'Jo', lastname: 'S***', email: 'j***@example.com', mobile: '04***123', identity: 'masked' });
  assert.deepEqual(shapeOwner(row, secret, true), { id: 42, firstname: 'Jo', lastname: 'Smith', email: 'jo@example.com', mobile: '0411111123', identity: 'ok' });
  assert.equal(shapeOwner(row, { ok: false, reason: 'unreachable' }, true).email, null);
});

test('deactivation refuses an upcoming booking and performs no write or send', async () => {
  const { sequelize } = require('../src/bootstrap/database');
  const { status } = require('../src/modules/dogs/dogs.status');
  const oldQuery = sequelize.query;
  const oldTransaction = sequelize.transaction;
  const calls = [];
  try {
    sequelize.transaction = async (fn) => fn({});
    sequelize.query = async (sql) => {
      calls.push(sql);
      if (sql.includes('FROM dtm_dogs WHERE id')) return [[{ id: 4, userid: 8, name: 'Rex', isactive: 1 }]];
      if (sql.includes('FROM dtm_booking_dog')) return [[{ id: 300 }]];
      throw new Error(`Unexpected DB write: ${sql}`);
    };
    const result = await status(4, false, { id: 1, user: { id: 1 } });
    assert.equal(result.code, 409);
    assert.equal(calls.length, 2);
  } finally {
    sequelize.query = oldQuery;
    sequelize.transaction = oldTransaction;
  }
});

test('dog API returns current database rows with masked owner details and applies validated filters', async () => {
  const app = require('../src/bootstrap/app');
  const laravel = require('../src/services/laravel.service');
  const authHelper = require('../src/modules/auth/auth.helper');
  const { queries } = require('../src/modules/dogs/dogs.queries');
  const { identity } = require('../src/services/identity.service');
  const { unlock, access } = require('./_identity-access');
  const fakeDb = require('./_fake-db');
  const old = { list: queries.list, count: queries.count, one: queries.one, lookup: identity.lookup, search: identity.search, check: laravel.checkEmailPassword };
  const db = fakeDb.install({ Roll: [{ id: 1, name: 'Administrator', access_level: 'all', access_type: 'all' }], User: [{ id: 1, firstname: 'Admin', lastname: 'A***', email: 'a***@example.com', roll_id: 1, active: '1', is_deleted: '0', is_2fa_enable: '0', emailverification: '1' }] });
  const seen = [];
  const row = { id: 15, dogid: 20015, userid: 42, name: 'Rex', breed: 'Poodle', gender: 'male', isactive: 1, suspend: '0', draft: 0, firstname: 'Jo', masked_lastname: 'S***', masked_email: 'j***@example.com', masked_mobile: '04***123',
    behaviourtraits: '["Friendly"]', favouriteactivities: '["Walks"]', dog_image_url: '{"image_main_url":"https://example.com/rex.jpg"}' };
  try {
    process.env.SNIFFSPACE_BLOCK_ALL_SENDS = '1';
    authHelper.resetLockouts();
    laravel.checkEmailPassword = async () => ({ ok: true, user: { id: 1, email: 'u1@test.example', firstname: 'Admin', lastname: 'A***', access_level: 'admin' } });
    queries.list = async (filters, paging) => { seen.push({ filters, paging }); return [row]; };
    queries.count = async () => 1;
    queries.one = async () => row;
    identity.search = async () => ({ ok: true, ids: [] });
    identity.lookup = async () => { throw new Error('The identity store must not be called before access-code verification.'); };
    const sign = await request(app).post('/api/auth/sign-in').send({ email: 'u1@test.example', password: 'pw' });
    assert.equal(sign.status, 200);
    const token = sign.body.data.token;
    const res = await request(app).get('/api/dogs?owner_id=42&status=active&suspended=0&vaccination=current&search=Rex&created_from=2026-01-01&created_to=2026-12-31').set('Authorization', `Bearer ${token}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.rows[0].owner.email, 'j***@example.com');
    assert.equal(res.body.data.rows[0].owner.identity, 'masked');
    assert.deepEqual(res.body.data.rows[0].behaviourtraits, ['Friendly']);
    assert.equal(res.body.data.rows[0].photo_url, 'https://example.com/rex.jpg');
    assert.equal(seen[0].filters.owner_id, 42);
    assert.equal(seen[0].filters.created_to_exclusive, '2027-01-01');
    identity.lookup = async () => ({ ok: true, byId: new Map([[42, { lastname: 'Smith', email: 'jo@example.com', mobile: '0411111123' }]]) });
    const authId = unlock(token); // No OTP dispatch: test grants the in-memory gate directly.
    const revealed = await request(app).get('/api/dogs/15').set('Authorization', `Bearer ${token}`);
    assert.equal(revealed.body.data.dog.owner.email, 'jo@example.com');
    access.revoke(authId);
    const maskedAgain = await request(app).get('/api/dogs/15').set('Authorization', `Bearer ${token}`);
    assert.equal(maskedAgain.body.data.dog.owner.email, 'j***@example.com');
    assert.equal((await request(app).get('/api/dogs?status=unknown').set('Authorization', `Bearer ${token}`)).status, 400);
    assert.equal((await request(app).get('/api/dogs/abc').set('Authorization', `Bearer ${token}`)).status, 400);
  } finally {
    Object.assign(queries, { list: old.list, count: old.count, one: old.one });
    identity.lookup = old.lookup;
    identity.search = old.search;
    access._reset();
    laravel.checkEmailPassword = old.check;
    db.restore();
  }
});

test('changed dog fields use app limits; unchanged legacy values remain editable', async () => {
  const { strictChangeError, edit } = require('../src/modules/dogs/dogs.status');
  const { sequelize } = require('../src/bootstrap/database');
  const log = require('../src/helpers/log.helper');
  assert.equal(strictChangeError('name', 'A'.repeat(15)), null);
  assert.match(strictChangeError('name', 'A'.repeat(16)), /15 characters/);
  assert.equal(strictChangeError('breed', 'A'.repeat(22)), null);
  // Owner, 3 Dec 2026: the new system's own words now (sniff-node "Maximum 22 characters allowed for breed").
  assert.match(strictChangeError('breed', 'A'.repeat(23)), /Maximum 22 characters allowed for breed/);
  assert.equal(strictChangeError('weight', 200), null);
  assert.match(strictChangeError('weight', 201), /200 kg/);
  const oldQuery = sequelize.query;
  const oldTransaction = sequelize.transaction;
  const oldLog = log.writeActivity;
  const calls = [];
  try {
    sequelize.transaction = async (fn) => fn({});
    log.writeActivity = async () => true;
    sequelize.query = async (sql, opts) => {
      calls.push({ sql, opts });
      if (sql.startsWith('SELECT * FROM dtm_dogs')) return [[{ id: 9, userid: 42, name: 'A'.repeat(30), breed: 'Old breed', vaccinationdate: '2027-01-01', suspend: '0' }]];
      return [[], {}];
    };
    const result = await edit(9, { name: 'A'.repeat(30), breed: 'New Breed' }, { id: 1, user: { id: 1 } });
    assert.equal(result.status, '1');
    const update = calls.find((call) => call.sql.startsWith('UPDATE dtm_dogs'));
    assert.match(update.sql, /breed = :breed/);
    assert.doesNotMatch(update.sql, /name = :name/);
    assert.doesNotMatch(update.sql, /vaccination_1m_reminder_sent_at/);
  } finally { sequelize.query = oldQuery; sequelize.transaction = oldTransaction; log.writeActivity = oldLog; }
});

test('new vaccination date resets reminder guards without dispatching anything', async () => {
  const { edit } = require('../src/modules/dogs/dogs.status');
  const { sequelize } = require('../src/bootstrap/database');
  const log = require('../src/helpers/log.helper');
  const old = { query: sequelize.query, transaction: sequelize.transaction, activity: log.writeActivity };
  let update;
  try {
    sequelize.transaction = async (fn) => fn({});
    log.writeActivity = async () => true;
    sequelize.query = async (sql, opts) => {
      // Owner, 3 Dec 2026: a changed vaccination due date must be after today (the app's rule), so the new date here
      // renews an expired one - the reminder guards still reset and nothing is sent.
      if (sql.startsWith('SELECT * FROM dtm_dogs')) return [[{ id: 9, userid: 42, name: 'Rex', vaccinationdate: '2020-01-01', suspend: '1' }]];
      if (sql.startsWith('UPDATE dtm_dogs')) update = { sql, opts };
      return [[], {}];
    };
    const result = await edit(9, { name: 'Rex', vaccinationdate: '2031-01-01' }, { id: 1, user: { id: 1 } });
    assert.equal(result.status, '1');
    assert.equal(update.opts.replacements.suspend, '0');
    assert.match(update.sql, /vaccination_1m_reminder_sent_at = NULL/);
    assert.match(update.sql, /vaccination_suspend_push_sent_at = NULL/);
  } finally { sequelize.query = old.query; sequelize.transaction = old.transaction; log.writeActivity = old.activity; }
});
