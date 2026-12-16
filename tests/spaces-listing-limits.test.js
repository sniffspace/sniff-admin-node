const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const locks = require("../src/helpers/lock.helper");
const editing = require("../src/modules/spaces/spaces.edit");
const manage = require("../src/modules/spaces/spaces.manage");

/**
 * Substitutes only local query results and refuses writes or unrelated queries.
 *
 * @param {object} t - Test context that restores each mock.
 * @returns {object} A mutable configuration and a published space with eight existing pictures.
 */
function fixture(t) {
  const settings = { space_photo_min_count: "3", space_photo_max_count: "5", space_max_dogs_min: "4" };
  const stored = {
    id: 42, userid: 7, isdraft: 0, maxdogs: 2, name: "Garden",
    photourls: JSON.stringify(Array.from({ length: 8 }, (_, i) => `https://cdn.example/${i}.jpg`)),
  };
  const reads = [];
  t.mock.method(manage, "loadSpace", async () => stored);
  t.mock.method(locks, "withNamedLock", async (_key, _message, work) => work());
  t.mock.method(sequelize, "query", async (sql, options) => {
    if (sql.includes("FROM dtm_configuration")) {
      reads.push(options.replacements.keys);
      return [Object.entries(settings).map(([config_key, config_value], id) => ({ id: id + 1, config_key, config_value }))];
    }
    if (sql.includes("FROM dtm_lookup") || sql.includes("FROM dtm_space_logs")) return [[]];
    if (sql.includes("FROM dtm_user WHERE id")) return [[{ id: 7 }]];
    assert.fail("Unexpected database access");
  });
  return { settings, stored, reads };
}

test("new and edit forms use the current three public listing limits without changing stored dog capacity", async t => {
  const { stored, reads, settings } = fixture(t);
  const create = (await editing.newData()).data;
  assert.deepEqual(create.rules, { photo_min: 3, photo_max: 5, max_dogs_min: 4 });
  assert.equal(create.values.maxdogs, 4);
  settings.space_max_dogs_min = "5";
  const edit = (await editing.editData(stored.id)).data;
  assert.deepEqual(edit.rules, { photo_min: 3, photo_max: 5, max_dogs_min: 5 });
  assert.equal(edit.values.maxdogs, 2);
  assert.equal(reads.length, 2);
  for (const keys of reads) assert.deepEqual([...keys].sort(), Object.keys(settings).sort());
});

test("published edits use the configured photo and dog boundaries but allow unrelated edits on old listings", async t => {
  const { stored } = fixture(t);
  const body = editing.formOf(stored);
  const check = changes => editing.check(stored, { ...body, ...changes });
  assert.equal((await check({ name: "New garden" })).error, undefined);
  for (const n of [2, 3, 4, 5, 6]) {
    const result = await check({ photos: body.photos.slice(0, n) });
    assert.equal(result.error?.data.field, n < 3 || n > 5 ? "photos" : undefined, `${n} photos`);
  }
  for (const n of [3, 4, 5]) {
    const result = await check({ maxdogs: n });
    assert.equal(result.error?.data.field, n < 4 ? "maxdogs" : undefined, `${n} dogs`);
  }
});

test("new published spaces cannot bypass the current limits with no pictures or an empty dog count", async t => {
  fixture(t);
  const values = (await editing.newData()).data.values;
  const create = patch => editing.create({
    ...values, name: "Garden", owner_id: 7, isdraft: false, acknowledge: true,
    client_request_id: "34d47200-f625-48c1-82a0-01af3a26dd04", ...patch,
  }, { id: 1 });
  assert.equal((await create({ maxdogs: 3 })).data.field, "maxdogs");
  assert.equal((await create({ maxdogs: null })).data.field, "maxdogs");
  assert.equal((await create({ maxdogs: 4 })).data.field, "photos");
});

test("missing and unsupported stored values retain the existing environment and default rules", async t => {
  const { settings } = fixture(t);
  Object.assign(settings, { space_photo_min_count: "0", space_photo_max_count: "21", space_max_dogs_min: "100" });
  const fallback = { photo_min: editing.RULES.photoMin(), photo_max: editing.RULES.photoMax(), max_dogs_min: editing.RULES.maxDogsMin() };
  assert.deepEqual((await editing.newData()).data.rules, fallback);
  Object.assign(settings, { space_photo_min_count: "11", space_photo_max_count: "4", space_max_dogs_min: "4.5" });
  assert.deepEqual((await editing.newData()).data.rules, fallback);
});

test("partial settings use the deployment fallback without introducing an impossible photo range", async t => {
  const { settings } = fixture(t);
  for (const [name, value] of Object.entries({ SPACE_PHOTO_MIN_COUNT: "5", SPACE_PHOTO_MAX_COUNT: "12", SPACE_MAX_DOGS_MIN: "3" })) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = value;
  }
  delete settings.space_photo_min_count;
  delete settings.space_max_dogs_min;
  settings.space_photo_max_count = "7";
  assert.deepEqual((await editing.newData()).data.rules, { photo_min: 5, photo_max: 7, max_dogs_min: 3 });
  settings.space_photo_max_count = "4";
  assert.deepEqual((await editing.newData()).data.rules, { photo_min: 5, photo_max: 12, max_dogs_min: 3 });
  delete settings.space_photo_max_count;
  assert.deepEqual((await editing.newData()).data.rules, { photo_min: 5, photo_max: 12, max_dogs_min: 3 });
});

test("an absent configuration table uses existing limits but a failed read cannot relax save validation", async t => {
  const unavailable = new Error("Configuration unavailable");
  let missing = true;
  t.mock.method(sequelize, "query", async sql => {
    if (sql.includes("FROM dtm_lookup")) return [[]];
    assert.match(sql, /FROM dtm_configuration/);
    if (missing) throw Object.assign(new Error("Missing table"), { original: { code: "ER_NO_SUCH_TABLE" } });
    throw unavailable;
  });
  const { data } = await editing.newData();
  assert.equal(data.rules.photo_min, editing.RULES.photoMin());
  assert.equal(data.rules.photo_max, editing.RULES.photoMax());
  assert.equal(data.values.maxdogs, editing.RULES.maxDogsMin());
  missing = false;
  await assert.rejects(editing.check({ isdraft: 1 }, data.values), unavailable);
});
