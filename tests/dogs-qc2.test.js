// BUG-2827 - dog module QC (positive and negative), the fixes proven:
//   filters: gender in any case ('Male' on 2,635 live dogs), breed by any part in any case
//   (the filter needed the exact stored spelling), a dog whose owner row is gone (4 live dogs)
//   shaped as "owner missing" and never sent to the identity store,
//   storability: emoji / non-Latin-1 in a name (latin1 column) and emoji in breed / description
//   refused in the app's words; the app's restricted words on a CHANGED name, breed or
//   description; gender accepted in any case and stored in one;
//   create: a dog made by an admin starts switched OFF (the app never reads `draft`).
// SQL is stubbed; nothing is written or sent.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { buildWhere, SORTS } = require('../src/modules/dogs/dogs.queries');
const helper = require('../src/modules/dogs/dogs.helper');
const v = require('../src/modules/dogs/dogs.validator');
const { strictChangeError } = require('../src/modules/dogs/dogs.status');
const manage = require('../src/modules/dogs/dogs.manage');
const { sequelize } = require('../src/bootstrap/database');
const { identity } = require('../src/services/identity.service');
const log = require('../src/helpers/log.helper');

const ROW = (o = {}) => ({
  id: 9, dogid: 2009, userid: 42, name: 'Rex', size: 2, description: '', birthdate: '2020-01-01', gender: 'Male', breed: 'Labrador', weight: 20,
  vaccinationdate: '2030-01-01', desexed: 1, socialisation: '1', energylevel: 'High', training_level: 'Basic', behaviourtraits: '["Reactive"]', favouriteactivities: '[]',
  dog_image_url: {}, draft: 0, dogwaiver: 1, dogwaivertime: null, createddate: '2026-01-01 10:00:00', updated_date: null, isactive: 1, suspend: '0', avg_rating: 0, total_review: 0,
  firstname: 'Jo', masked_lastname: 'S***', masked_email: 'j***@example.com', masked_mobile: '04***123', owner_row_id: 42, ...o,
});

test('filters: gender matches any stored case; breed matches any part in any case, LIKE wildcards escaped', () => {
  const g = buildWhere({ gender: 'female' });
  assert.match(g.sql, /LOWER\(TRIM\(d\.gender\)\) = :gender/);
  assert.equal(g.params.gender, 'female');
  const b = buildWhere({ breed: 'LAB_%' });
  assert.match(b.sql, /LOWER\(d\.breed\) LIKE :breed/);
  assert.equal(b.params.breed, '%lab\\_\\%%');
  assert.ok(Object.keys(SORTS).includes('breed'));
});

test('validation: the gender filter and fields take Male / FEMALE and store one spelling', () => {
  assert.equal(v.list.validate({ gender: 'Male' }).value.gender, 'male');
  assert.equal(v.edit.validate({ name: 'Rex', gender: ' FEMALE ' }).value.gender, 'female');
  assert.match(String(v.list.validate({ gender: 'dog' }).error?.message), /Choose male or female/);
  assert.equal(v.create.validate({ owner_id: 42, name: 'Rex', birthdate: '2020-01-01', gender: 'Female', vaccinationdate: '2030-01-01', size: 2 }).value.gender, 'female');
});

test('validation: what the dtm_dogs columns cannot hold is refused in the app\'s words', () => {
  for (const [body, words] of [
    [{ name: 'Rex 🐶' }, /emoji and special symbols/],
    [{ name: 'Жучка' }, /standard letters/],
    [{ name: 'Rex', breed: 'Lab 🐶' }, /emoji and special symbols/],
    [{ name: 'Rex', description: 'Loves 🎾' }, /emoji and special symbols/],
    [{ name: 'Rex<b>' }, /cannot contain the < or > characters/], // the new system's words (owner, 3 Dec 2026)
    [{ name: '' }, /enter the dog name/i],
  ]) {
    const { error } = v.edit.validate(body);
    assert.ok(error, JSON.stringify(body));
    assert.match(error.message, words, JSON.stringify(body));
  }
  assert.equal(v.create.validate({ owner_id: 42, name: 'Rex 🐶', birthdate: '2020-01-01', gender: 'male', vaccinationdate: '2030-01-01', size: 2 }).error?.message.includes('emoji'), true);
  /* Latin-1 accents are fine (live has them) */
  assert.equal(v.edit.validate({ name: 'Zoë' }).error, undefined);
  assert.equal(v.edit.validate({ name: 'Rex', breed: 'Bichon Frisé' }).error, undefined);
});

test('changed values: the app\'s restricted words refuse a name, breed or description; "dog" itself stays allowed', () => {
  assert.equal(strictChangeError('name', 'Rex'), null);
  assert.equal(strictChangeError('name', 'Dog'), null, 'the word dog is excepted in the name list');
  // The new system's words for a blocked name word (owner, 3 Dec 2026), the same sentence the app shows.
  assert.match(String(strictChangeError('name', 'Sniffspace')), /“Sniffspace” is not allowed in a name\. Please use your real name\./);
  assert.match(String(strictChangeError('breed', 'Rspca mix')), /not allowed here/);
  assert.match(String(strictChangeError('description', 'Ask MyGov about him')), /not allowed here/);
  assert.equal(strictChangeError('description', 'Loves the park'), null);
  assert.match(String(strictChangeError('name', 'R'.repeat(16))), /Maximum 15 characters allowed for dog name/); // the new system's words (owner, 3 Dec 2026)
});

test('an owner row that no longer exists: shaped as missing, never linked as #0, never looked up', async () => {
  const gone = helper.shapeDog(ROW({ owner_row_id: null, firstname: null, masked_lastname: null, masked_email: null, masked_mobile: null }), null, true);
  assert.deepEqual(gone.owner, { id: 42, firstname: '', lastname: '', email: '', mobile: '', identity: 'masked', missing: true });
  const fine = helper.shapeDog(ROW(), null, false);
  assert.equal(fine.owner.missing, undefined, 'a normal owner keeps the shape every other screen reads');
  assert.equal(fine.owner.lastname, 'S***');
  assert.equal(fine.gender, 'male', "'Male' is read as male");
  assert.equal(helper.shapeDog(ROW({ gender: 'others' }), null, false).gender, 'others', 'an unknown value is shown as stored');
  assert.equal(helper.shapeDog(ROW({ gender: '' }), null, false).gender, null);

  /* After the code a list reads its people through identity.forList (owner, 4 Dec 2026), never the record page's read. */
  const asked = [];
  const saved = { lookup: identity.lookup, forList: identity.forList };
  identity.lookup = async () => { throw new Error('a list never uses the read of a record page'); };
  identity.forList = async (ids) => { asked.push(ids); return { ok: true, byId: new Map(), pending: new Set() }; };
  try {
    const { queries } = require('../src/modules/dogs/dogs.queries');
    const old = { list: queries.list, count: queries.count };
    queries.list = async () => [ROW({ owner_row_id: null }), ROW({ id: 10, userid: 43, owner_row_id: 43 })];
    queries.count = async () => 2;
    try {
      const out = await helper.list({}, { page: 1, perPage: 25, limit: 25, offset: 0, sort: 'id', order: 'desc' }, true);
      assert.deepEqual(asked, [[43]], 'only the owner that exists is asked for');
      assert.equal(out.rows[0].owner.missing, true);
      assert.equal(out.rows[1].owner.identity, 'missing', 'asked, not found in the store');
    } finally { Object.assign(queries, old); }
  } finally { Object.assign(identity, saved); }
});

test('create: the new dog is switched OFF and marked draft; the owner must be an active dog account; dogs_count goes up', async () => {
  const old = { query: sequelize.query, transaction: sequelize.transaction, activity: log.writeActivity };
  const calls = [];
  sequelize.transaction = async (fn) => fn({});
  log.writeActivity = async () => true;
  sequelize.query = async (sql, opts) => {
    calls.push({ sql: String(sql).replace(/\s+/g, ' '), opts });
    if (sql.includes('FROM dtm_user WHERE id')) return [[{ id: 42, access_level: 'front', account_type: 'dog', active: '1', is_deleted: '0' }]];
    if (sql.includes('LAST_INSERT_ID')) return [[{ id: 777 }]];
    return [[], {}];
  };
  try {
    const r = await manage.create({ owner_id: 42, name: 'Rex', birthdate: '2020-01-01', gender: 'male', vaccinationdate: '2030-01-01', size: 2 }, { id: 1, user: { id: 1 } });
    assert.equal(r.status, '1');
    assert.equal(r.code, 201);
    assert.match(r.message, /switched off/i);
    assert.deepEqual(r.data, { id: 777, dogid: 200777 });
    const insert = calls.find((c) => c.sql.startsWith('INSERT INTO dtm_dogs'));
    assert.match(insert.sql, /isactive, suspend, draft, dogwaiver, dogwaivertime, avg_rating, total_review\) VALUES \(.*0, :suspend, 1, 0, NULL, 0, 0\)/, 'isactive 0, draft 1, no waiver');
    assert.equal(insert.opts.replacements.suspend, '0');
    assert.ok(calls.some((c) => c.sql.includes('dogs_count = COALESCE(dogs_count, 0) + 1')));
    assert.ok(calls.some((c) => c.sql.includes('INSERT INTO dtm_dog_logs') && c.opts.replacements.changes.includes('"isactive":0')));

    sequelize.query = async (sql) => (sql.includes('FROM dtm_user WHERE id') ? [[{ id: 42, access_level: 'front', account_type: 'host', active: '1', is_deleted: '0' }]] : [[], {}]);
    const host = await manage.create({ owner_id: 42, name: 'Rex', birthdate: '2020-01-01', gender: 'male', vaccinationdate: '2030-01-01', size: 2 }, { id: 1, user: { id: 1 } });
    assert.equal(host.code, 409);
    sequelize.query = async () => [[], {}];
    const none = await manage.create({ owner_id: 42, name: 'Rex', birthdate: '2020-01-01', gender: 'male', vaccinationdate: '2030-01-01', size: 2 }, { id: 1, user: { id: 1 } });
    assert.equal(none.code, 404);
    const bad = await manage.create({ owner_id: 42, name: 'Sniffspace', birthdate: '2020-01-01', gender: 'male', vaccinationdate: '2030-01-01', size: 2 }, { id: 1, user: { id: 1 } });
    assert.equal(bad.code, 422);
  } finally { sequelize.query = old.query; sequelize.transaction = old.transaction; log.writeActivity = old.activity; }
});

test('BUG-2829: search finds any part of the name, BREED or owner first name; several words = every word somewhere; real fields only after the code', async () => {
  const { searchFiltersFor } = helper;
  const saved = identity.search;
  identity.search = async (text) => ({ ok: true, ids: text.toLowerCase() === 'guest' ? [42] : [] });
  try {
    /* one word: the phrase anywhere, breed included */
    const one = buildWhere((await searchFiltersFor({ search: 'labr' }, false)).filters);
    assert.match(one.sql, /d\.name LIKE :namePart COLLATE utf8mb4_unicode_ci OR d\.breed LIKE :namePart COLLATE utf8mb4_unicode_ci OR EXISTS \(SELECT 1 FROM dtm_user owner_search/);
    assert.equal(one.params.namePart, '%labr%');
    assert.doesNotMatch(one.sql, /ownerWord0/, 'one word: no per-word block');

    /* two words while masked (CHANGE-2831): every word in name / breed / first name AND the real fields - the rows stay masked */
    const masked = await searchFiltersFor({ search: 'ubed lab' }, false);
    assert.deepEqual(masked.filters.search_words, ['ubed', 'lab']);
    assert.deepEqual(masked.filters.owner_words.map((w) => w.word), ['ubed', 'lab']);
    const m = buildWhere(masked.filters);
    assert.match(m.sql, /\(d\.name LIKE :ownerWord0 COLLATE utf8mb4_unicode_ci OR d\.breed LIKE :ownerWord0 COLLATE utf8mb4_unicode_ci OR EXISTS \(SELECT 1 FROM dtm_user owner_word0 [^)]*firstname LIKE :ownerWord0 COLLATE utf8mb4_unicode_ci\)\) AND \(d\.name LIKE :ownerWord1/);
    assert.equal(m.params.ownerWord0, '%ubed%');
    assert.equal(m.params.ownerWord1, '%lab%');
    assert.equal(masked.notice, null);

    /* two words after the code: the real surname joins each word */
    const real = await searchFiltersFor({ search: 'ubed Guest' }, true);
    const r = buildWhere(real.filters);
    assert.match(r.sql, /d\.breed LIKE :ownerWord1/);
    assert.match(r.sql, /OR d\.userid IN \(:ownerWordIds1\)/);
    assert.deepEqual(r.params.ownerWordIds1, [42]);

    /* a number stays an exact id / booking match - no text scan (the booking lookup is stubbed: no database here) */
    const { queries } = require('../src/modules/dogs/dogs.queries');
    const savedBooking = queries.bookingDogIds;
    queries.bookingDogIds = async () => [];
    let n;
    try { n = buildWhere((await searchFiltersFor({ search: '2009' }, false)).filters); } finally { queries.bookingDogIds = savedBooking; }
    assert.doesNotMatch(n.sql, /LIKE/);
    assert.equal(n.params.searchId, 2009);
  } finally { identity.search = saved; }
});
