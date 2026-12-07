// Owner, 3 Dec 2026 - the dogs list: every column sorts on the server (every sort comes from the API),
// empty values last both ways, every order ending on the dog's id; the status shown on the badge is
// worked out once, in SQL, and the Status filter and sort use that same expression (no mismatch
// anywhere). SQL is stubbed; nothing is written or sent.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { buildWhere, orderBy, queries, SORTS, STATE_SQL, STATES } = require('../src/modules/dogs/dogs.queries');
const helper = require('../src/modules/dogs/dogs.helper');
const v = require('../src/modules/dogs/dogs.validator');
const { OPTIONS } = require('../src/modules/dogs/dogs.options');
const { sequelize } = require('../src/bootstrap/database');

const ROW = (o = {}) => ({
  id: 9, dogid: 2009, userid: 42, name: 'Rex', size: 2, description: '', birthdate: '2020-01-01', gender: 'male', breed: 'Labrador', weight: 20,
  vaccinationdate: '2030-01-01', desexed: 1, socialisation: '1', energylevel: 'High', training_level: 'Basic', behaviourtraits: '[]', favouriteactivities: '[]',
  dog_image_url: {}, draft: 0, dogwaiver: 1, dogwaivertime: null, createddate: '2026-01-01 10:00:00', updated_date: null, isactive: 1, suspend: '0', avg_rating: 0, total_review: 0,
  firstname: 'Jo', masked_lastname: 'S***', masked_email: 'j***@example.com', masked_mobile: '04***123', owner_row_id: 42, ...o,
});

/**
 * Runs `fn` with sequelize.query replaced by a recorder that answers every SELECT with no rows.
 *
 * @param {(calls: { sql: string, replacements: object }[]) => Promise<void>} fn - The test body.
 * @returns {Promise<void>} Resolves when the body has run and the real query is back.
 */
const recording = async (fn) => {
  const original = sequelize.query;
  const calls = [];
  sequelize.query = async (sql, opts = {}) => { calls.push({ sql, replacements: opts.replacements || {} }); return [[{ n: 0 }], {}]; };
  try { await fn(calls); } finally { sequelize.query = original; }
};

test('every list column has a server sort, and the API accepts exactly those keys', () => {
  assert.deepEqual(Object.keys(SORTS).sort(), ['breed', 'created', 'gender', 'id', 'name', 'owner', 'size', 'status', 'vaccination']);
  for (const sort of Object.keys(SORTS)) for (const order of ['asc', 'desc']) assert.equal(v.list.validate({ sort, order }).error, undefined, `${sort} ${order}`);
  assert.ok(v.list.validate({ sort: 'password' }).error, 'an unknown sort key is refused, never put into SQL');
});

test('every sort puts empty values last in both directions and ends on the dog id', () => {
  for (const [key, def] of Object.entries(SORTS)) {
    for (const order of ['asc', 'desc']) {
      const dir = order === 'asc' ? 'ASC' : 'DESC';
      const sql = orderBy({ sort: key, order });
      assert.ok(sql.endsWith(`d.id ${dir}`), `${key} ${order} ends on the id: ${sql}`);
      if (def.empty) assert.ok(sql.startsWith(`${def.empty} ASC, `), `${key} ${order}: empties go last whichever way`);
      for (const column of def.by) if (column !== 'd.id') assert.ok(sql.includes(`${column} ${dir}`), `${key} ${order} sorts by ${column}`);
    }
  }
  assert.equal(orderBy({ sort: 'owner', order: 'asc' }), "(u.id IS NULL OR u.firstname IS NULL OR TRIM(u.firstname) = '') ASC, u.firstname ASC, u.lastname ASC, d.userid ASC, d.id ASC");
  assert.equal(orderBy({ sort: 'size', order: 'desc' }), '(d.size IS NULL OR d.size NOT IN (1, 2, 3, 4, 5)) ASC, d.size DESC, d.id DESC');
  assert.equal(orderBy({ sort: 'nonsense', order: 'asc' }), 'd.id ASC', 'an unknown key falls back to the id order');
});

test('the status sort orders by the same expression the badge shows, in the fixed status order', () => {
  const sql = orderBy({ sort: 'status', order: 'asc' });
  assert.ok(sql.includes(STATE_SQL), 'the sort reads the badge expression itself');
  STATES.forEach((key, i) => assert.ok(sql.includes(`WHEN '${key}' THEN ${i + 1}`), `${key} ranks ${i + 1}`));
  assert.deepEqual(STATES, ['draft', 'inactive', 'review', 'suspended', 'vaccination', 'active']);
});

test('the page query joins the owner only when sorting by the owner, and always binds today for the status', async () => {
  await recording(async (calls) => {
    await queries.list({ today: '2026-12-03' }, { sort: 'owner', order: 'asc', limit: 25, offset: 0 });
    await queries.list({ today: '2026-12-03' }, { sort: 'name', order: 'asc', limit: 25, offset: 0 });
    const [owner, name] = calls;
    const pageOf = (sql) => sql.slice(sql.indexOf('(SELECT d.id'), sql.indexOf(') page'));
    assert.match(pageOf(owner.sql), /LEFT JOIN dtm_user u ON u\.id = d\.userid/);
    assert.doesNotMatch(pageOf(name.sql), /dtm_user/);
    for (const call of calls) {
      assert.equal(call.replacements.today, '2026-12-03');
      assert.match(call.sql, /AS state_key/);
    }
  });
});

test('the Status filter matches the badge expression exactly; Needs review is any value but 0 or 1', () => {
  const w = buildWhere({ state: 'vaccination', today: '2026-12-03' });
  assert.equal(w.sql, `${STATE_SQL} = :state`);
  assert.deepEqual(w.params, { state: 'vaccination', today: '2026-12-03' });
  for (const state of STATES) assert.equal(v.list.validate({ state }).error, undefined, state);
  assert.match(String(v.list.validate({ state: 'expired' }).error?.message), /Choose a valid status/);
  assert.equal(buildWhere({ suspended: 'invalid' }).sql, "(d.suspend IS NULL OR d.suspend NOT IN ('0', '1'))");
  assert.match(STATE_SQL, /WHEN d\.suspend IS NULL OR d\.suspend NOT IN \('0', '1'\) THEN 'review'/);
});

// 3 Dec 2026: a switched-off dog reads "Deactivated" (was "Inactive"), the word customers and admins use for the
// same thing, so the word keeps one colour (grey) on every screen.
test('the filter options name every status in the words of its badge', () => {
  assert.deepEqual(OPTIONS.state.map((o) => o.value).sort(), [...STATES].sort());
  assert.deepEqual(Object.fromEntries(OPTIONS.state.map((o) => [o.value, o.label])), {
    active: 'Active', vaccination: 'Vaccination expired', suspended: 'Suspended', review: 'Needs review', inactive: 'Deactivated', draft: 'Draft',
  });
});

test('a dog row carries the status SQL worked out; a row without it (a stub) gets the same answer from its flags', () => {
  const fromSql = helper.shapeDog(ROW({ state_key: 'suspended', is_suspended: 1, is_suspension_unknown: 0, is_vaccination_expired: 1 }), null, false);
  assert.equal(fromSql.state, 'suspended');
  assert.equal(fromSql.suspended, true);
  assert.equal(fromSql.vaccination_expired, true);
  const cases = [
    [{ draft: 1, isactive: 0, suspend: '1' }, 'draft'],
    [{ isactive: 0, suspend: '1' }, 'inactive'],
    [{ suspend: '' }, 'review'],
    [{ suspend: null }, 'review'],
    [{ suspend: '2' }, 'review'],
    [{ suspend: '1', vaccinationdate: '2000-01-01' }, 'suspended'],
    [{ vaccinationdate: '2000-01-01' }, 'vaccination'],
    [{}, 'active'],
  ];
  for (const [o, state] of cases) assert.equal(helper.shapeDog(ROW(o), null, false).state, state, JSON.stringify(o));
});

test('the dog page reads its status for the site day', async () => {
  await recording(async (calls) => {
    await helper.one(9, false);
    assert.match(calls[0].sql, /AS state_key/);
    assert.match(String(calls[0].replacements.today), /^\d{4}-\d{2}-\d{2}$/);
  });
});
