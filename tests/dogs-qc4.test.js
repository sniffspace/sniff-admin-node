// Owner, 3 Dec 2026 - the dog edit page had no way to change the status: the edit form saves the dog's
// Status (switched on/off) and its suspension (myAdmin's "Profile status": Suspend / Resume) in the same
// save as the other fields. Switching off keeps the upcoming-booking guard; a refusal names its field so
// the form shows it under that control; a manual Suspend/Resume never resets the reminder stamps (a
// reminder already sent for the same vaccination date must never go out twice); "Draft" is an admin-made
// dog that is still switched off. SQL is stubbed; nothing is written or sent.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { sequelize } = require('../src/bootstrap/database');
const log = require('../src/helpers/log.helper');
const dogStatus = require('../src/modules/dogs/dogs.status');
const helper = require('../src/modules/dogs/dogs.helper');
const { STATE_SQL } = require('../src/modules/dogs/dogs.queries');
const v = require('../src/modules/dogs/dogs.validator');
const { siteNow } = require('../src/helpers/clock.helper');

const ADMIN = { id: 1, user: { id: 1 } };
const STORED = (o = {}) => ({
  id: 9, userid: 42, name: 'Rex', breed: 'Labrador', description: '', birthdate: '2020-01-01', vaccinationdate: '2030-01-01',
  gender: 'male', size: 2, weight: 20, desexed: 1, socialisation: 1, energylevel: 'High', training_level: 'Basic',
  behaviourtraits: '[]', favouriteactivities: '[]', isactive: 1, suspend: '0', draft: 0, dog_image_url: '{}', ...o,
});

/**
 * Runs `fn` with the database replaced by a recorder: the dog row answers its SELECT, the booking guard answers
 * with `booking` rows, and every other statement succeeds with nothing.
 *
 * @param {{ dog?: object, booking?: object[] }} answers - What the stubbed SELECTs return.
 * @param {(calls: { sql: string, replacements: object }[]) => Promise<void>} fn - The test body.
 * @returns {Promise<void>} Resolves when the body has run and the real database calls are back.
 */
const stubbed = async ({ dog = STORED(), booking = [] } = {}, fn) => {
  const old = { query: sequelize.query, transaction: sequelize.transaction, activity: log.writeActivity };
  const calls = [];
  sequelize.transaction = async (body) => body({});
  log.writeActivity = async () => true;
  sequelize.query = async (sql, opts = {}) => {
    const text = String(sql).replace(/\s+/g, ' ');
    calls.push({ sql: text, replacements: opts.replacements || {} });
    if (text.startsWith('SELECT * FROM dtm_dogs')) return [[dog]];
    if (text.includes('FROM dtm_booking_dog')) return [booking];
    return [[], {}];
  };
  try { await fn(calls); } finally { sequelize.query = old.query; sequelize.transaction = old.transaction; log.writeActivity = old.activity; }
};
const updateOf = (calls) => calls.find((c) => c.sql.startsWith('UPDATE dtm_dogs'));

test('the edit form may send Status and Suspension as true/false only', () => {
  assert.equal(v.edit.validate({ name: 'Rex', active: false, suspended: true }).error, undefined);
  assert.match(String(v.edit.validate({ name: 'Rex', active: '1' }).error?.message), /Choose active or inactive/);
  assert.match(String(v.edit.validate({ name: 'Rex', suspended: 'yes' }).error?.message), /Choose suspended or not suspended/);
});

test('switching a dog off with an upcoming booking is refused under the Status control, and nothing is written', async () => {
  await stubbed({ booking: [{ id: 55 }] }, async (calls) => {
    const r = await dogStatus.edit(9, { name: 'Rex', active: false }, ADMIN);
    assert.equal(r.status, '0');
    assert.equal(r.code, 409);
    assert.equal(r.type, 'dog_has_booking');
    assert.deepEqual(r.data, { field: 'active' });
    assert.match(r.message, /upcoming booking and cannot be deactivated/);
    assert.equal(updateOf(calls), undefined, 'no UPDATE when refused');
  });
});

test('switching off without a booking saves isactive = 0 with the other changes in one statement', async () => {
  await stubbed({}, async (calls) => {
    const r = await dogStatus.edit(9, { name: 'Rex', breed: 'Poodle', active: false }, ADMIN);
    assert.equal(r.status, '1');
    assert.equal(r.data.changed, true);
    const update = updateOf(calls);
    assert.match(update.sql, /breed = :breed/);
    assert.match(update.sql, /isactive = :isactive/);
    assert.equal(update.replacements.isactive, 0);
    assert.doesNotMatch(update.sql, /suspend = |_sent_at = NULL/, 'status alone touches neither suspension nor reminders');
    const logged = calls.find((c) => c.sql.startsWith('INSERT INTO dtm_dog_logs'));
    assert.deepEqual(JSON.parse(logged.replacements.changes).isactive, { from: 1, to: 0 });
  });
});

test('a manual Suspend writes suspend = 1 and keeps every reminder stamp', async () => {
  await stubbed({}, async (calls) => {
    const r = await dogStatus.edit(9, { name: 'Rex', suspended: true }, ADMIN);
    assert.equal(r.status, '1');
    const update = updateOf(calls);
    assert.equal(update.replacements.suspend, '1');
    assert.doesNotMatch(update.sql, /_sent_at = NULL/, 'no reminder can go out twice for the same date');
  });
});

test('a manual Resume clears a suspension and a "Needs review" value alike', async () => {
  for (const stored of ['1', '', null]) {
    await stubbed({ dog: STORED({ suspend: stored }) }, async (calls) => {
      const r = await dogStatus.edit(9, { name: 'Rex', suspended: false }, ADMIN);
      assert.equal(r.data.changed, true, `stored ${JSON.stringify(stored)}`);
      assert.equal(updateOf(calls).replacements.suspend, '0');
    });
  }
});

test('a renewed vaccination date still decides the suspension when the form does not choose one, and starts a new reminder cycle', async () => {
  await stubbed({ dog: STORED({ suspend: '1', vaccinationdate: '2020-01-01' }) }, async (calls) => {
    await dogStatus.edit(9, { name: 'Rex', vaccinationdate: '2031-06-01' }, ADMIN);
    const update = updateOf(calls);
    assert.equal(update.replacements.suspend, '0', 'a date after today lifts a vaccination suspension, as in the app');
    assert.match(update.sql, /vaccination_1m_reminder_sent_at = NULL/);
  });
});

test('a choice on the form wins over the date; the date change still starts a new reminder cycle', async () => {
  await stubbed({}, async (calls) => {
    await dogStatus.edit(9, { name: 'Rex', vaccinationdate: '2031-01-01', suspended: true }, ADMIN);
    const update = updateOf(calls);
    assert.equal(update.replacements.suspend, '1');
    assert.match(update.sql, /vaccination_suspend_email_sent_at = NULL/);
  });
});

test("a changed vaccination due date of today or earlier is refused under its field, in the app's words", async () => {
  await stubbed({}, async (calls) => {
    const r = await dogStatus.edit(9, { name: 'Rex', vaccinationdate: '2001-01-01' }, ADMIN);
    assert.equal(r.code, 422);
    assert.equal(r.message, 'Vaccination due date must be a future date');
    assert.deepEqual(r.data, { field: 'vaccinationdate' });
    assert.equal(updateOf(calls), undefined);
  });
  await stubbed({ dog: STORED({ vaccinationdate: '2001-01-01', suspend: '1' }) }, async (calls) => {
    const r = await dogStatus.edit(9, { name: 'Rex', breed: 'Poodle' }, ADMIN);
    assert.equal(r.status, '1', 'an unchanged expired date never blocks another change');
    assert.doesNotMatch(updateOf(calls).sql, /vaccinationdate =/);
  });
});

test('sending the stored Status and Suspension again changes nothing', async () => {
  await stubbed({}, async (calls) => {
    const r = await dogStatus.edit(9, { name: 'Rex', active: true, suspended: false }, ADMIN);
    assert.equal(r.data.changed, false);
    assert.equal(updateOf(calls), undefined);
  });
});

test('a refused new name names its field, so the form shows the message under it', async () => {
  await stubbed({}, async () => {
    const r = await dogStatus.edit(9, { name: 'R-e-x-y' }, ADMIN);
    assert.equal(r.code, 422);
    assert.deepEqual(r.data, { field: 'name' });
  });
});

test('"Draft" is an admin-made dog that is still switched off; switched on, it shows its real status', () => {
  assert.match(STATE_SQL, /WHEN d\.draft = 1 AND COALESCE\(d\.isactive, 0\) <> 1 THEN 'draft'/);
  const base = { draft: true, suspension_unknown: false, suspended: false, vaccination_expired: false };
  assert.equal(helper.stateOf({ ...base, active: false }), 'draft');
  assert.equal(helper.stateOf({ ...base, active: true }), 'active');
  assert.equal(helper.stateOf({ ...base, active: true, suspended: true }), 'suspended');
});

// Owner, 3 Dec 2026 - validation and blocked words as in the new system: the admin refuses what the app
// refuses, in the app's words (sniff-node validator.js createDogSchema + the create-dog form's minimums).
test('a changed dog field is checked with the new system\'s rule and words, in its order', () => {
  const { strictChangeError } = dogStatus;
  const cases = [
    ['name', '', 'Please enter the dog name.'],
    ['name', 'Abcdefghijklmnop', 'Maximum 15 characters allowed for dog name'],
    ['name', 'Rex<', 'Dog name can only contain letters, numbers, spaces and common name punctuation'],
    ['name', 'R-e-x-y', "Dog name can contain at most 2 of the special characters ' ’ - ."],
    ['name', 'Admin Sniff', '“Admin, Sniff” is not allowed in a name. Please use your real name.'],
    ['name', 'Sniff Admin Ato', '“Sniff, Admin, etc” is not allowed in a name. Please use your real name.'],
    ['breed', 'Ab', 'Minimum 3 characters required'],
    ['breed', 'Abcdefghijklmnopqrstuvw', 'Maximum 22 characters allowed for breed'],
    ['breed', 'Lab 2', "Breed can only contain letters, spaces and ' - . characters"],
    ['breed', 'Sniffspace Lab', '“Sniffspace” is not allowed here. Please use different wording.'],
    ['description', 'Hi', 'Minimum 6 characters required'],
    ['description', 'x'.repeat(2001), 'Maximum 2000 characters allowed for description'],
    ['description', 'Ask the admin team', '“admin” is not allowed here. Please use different wording.'],
    ['weight', 201, 'Weight cannot exceed 200 kg.'],
    ['birthdate', '2999-01-01', 'Date of birth must be a past date'],
    ['birthdate', siteNow().slice(0, 10), 'Date of birth must be a past date'],
    ['vaccinationdate', siteNow().slice(0, 10), 'Vaccination due date must be a future date'],
    ['vaccinationdate', '2001-01-01', 'Vaccination due date must be a future date'],
  ];
  for (const [key, value, message] of cases) assert.equal(strictChangeError(key, value), message, `${key} ${JSON.stringify(value).slice(0, 30)}`);
  for (const [key, value] of [['name', "Kurumi (Mimi)"], ['name', 'K9'], ['name', 'Dog'], ['breed', "Jack Russell"], ['description', 'Loves the park'], ['weight', 200]])
    assert.equal(strictChangeError(key, value), null, `${key} ${value} is allowed, as in the app`);
});

test('creating a dog: every missing field is named in the app\'s words', () => {
  const r = v.create.validate({}, { abortEarly: false });
  const byField = Object.fromEntries(r.error.details.map((d) => [d.path[0], d.message]));
  assert.equal(byField.name, 'Please enter the dog name.');
  assert.equal(byField.birthdate, "Please select the dog's birthdate.");
  assert.equal(byField.gender, "Please select the dog's gender.");
  assert.equal(byField.vaccinationdate, 'Please select the vaccination due date.');
  assert.equal(byField.size, 'Please select the size of your dog.');
  assert.equal(byField.owner_id, 'Select the dog owner.');
  assert.match(String(v.create.validate({ owner_id: 1, name: 'Rex', birthdate: '2020-01-01', gender: 'male', vaccinationdate: '2030-01-01', size: 2, weight: 1.5 }).error?.message), /whole kilograms/);
});

test('the form gets the server\'s own blocked words and limits with the options', () => {
  const { OPTIONS } = require('../src/modules/dogs/dogs.options');
  const edit = require('../src/modules/customers/customers.edit');
  assert.deepEqual(OPTIONS.blocked_words.name, [...edit.RESTRICTED_NAME_WORDS].filter((w) => !edit.RESTRICTED_NAME_EXCEPT.has(w)));
  assert.deepEqual(OPTIONS.blocked_words.free_text, [...edit.RESTRICTED_FREE_TEXT_WORDS]);
  assert.ok(!OPTIONS.blocked_words.name.includes('dog'), 'an exception word is never sent as blocked');
  assert.deepEqual(OPTIONS.limits, { name: 15, breed: 22, description: 2000, weight: 200, breed_min: 3, description_min: 6 });
});

test('a new dog name with < or > is refused in the same words as an edit', () => {
  const body = { owner_id: 1, name: 'Rex<b>', birthdate: '2020-01-01', gender: 'male', vaccinationdate: '2030-01-01', size: 2 };
  assert.equal(v.create.validate(body).error?.message, 'Dog name cannot contain the < or > characters');
  assert.equal(v.edit.validate({ name: 'Rex<b>' }).error?.message, 'Dog name cannot contain the < or > characters');
});

// Owner, 3 Dec 2026 - validation as in the new system: the app requires a birthdate, gender, vaccination due date
// and size. A legacy dog that never had one stays editable (nothing changes), but a value that is there cannot be
// emptied by an edit: the edit is refused under that field in the app's words, and nothing is written.
test('emptying a required field that has a value is refused under that field', async () => {
  const cases = [
    ['birthdate', null, "Please select the dog's birthdate."],
    ['gender', '', "Please select the dog's gender."],
    ['vaccinationdate', '', 'Please select the vaccination due date.'],
    ['size', null, 'Please select the size of your dog.'],
  ];
  for (const [field, value, message] of cases) {
    await stubbed({}, async (calls) => {
      const result = await dogStatus.edit(9, { name: 'Rex', [field]: value }, ADMIN);
      assert.equal(result.code, 422, field);
      assert.equal(result.message, message);
      assert.equal(result.data.field, field);
      assert.equal(updateOf(calls), undefined, `${field}: nothing is written`);
    });
  }
});

test('a legacy dog without a birthdate or size stays editable: the empty value is unchanged, so not checked', async () => {
  await stubbed({ dog: STORED({ birthdate: null, size: null, gender: null }) }, async (calls) => {
    const result = await dogStatus.edit(9, { name: 'Rexy', birthdate: null, size: null, gender: null }, ADMIN);
    assert.equal(result.status, '1');
    assert.equal(updateOf(calls).replacements.name, 'Rexy');
  });
});

// An untouched legacy value is never checked again. The form always sends the name and the server trims it, so a
// stored name with a stray space (and longer than today's 15 characters) must still count as unchanged.
test('a stored name with surrounding spaces is unchanged when the form sends it back trimmed', async () => {
  await stubbed({ dog: STORED({ name: 'Sir Barksalot the Third ' }) }, async (calls) => {
    const result = await dogStatus.edit(9, { name: 'Sir Barksalot the Third', breed: 'Poodle' }, ADMIN);
    assert.equal(result.status, '1', result.message);
    const update = updateOf(calls);
    assert.equal(update.replacements.breed, 'Poodle');
    assert.equal(Object.hasOwn(update.replacements, 'name'), false);
  });
});
