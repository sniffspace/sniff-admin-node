const { test } = require("node:test");
const assert = require("node:assert/strict");
const { queries } = require("../src/modules/dogs/dogs.queries");
const helper = require("../src/modules/dogs/dogs.helper");
const { identity } = require("../src/services/identity.service");

for (const [offset, size, total, counts] of [
  [0, 0, 0, 0], [0, 24, 24, 0], [0, 25, 25, 0], [0, 26, 1000000, 1],
  [25, 1, 26, 0], [25, 25, 50, 0], [75, 0, 51, 1],
]) {
  test(`filtered dogs at offset ${offset} with ${size} results need ${counts} extra counts`, async t => {
    const records = Array.from({ length: size }, (_, i) => ({ id: offset + i + 1, userid: 33, owner_row_id: null }));
    const list = t.mock.method(queries, "list", async () => records);
    const count = t.mock.method(queries, "count", async () => total);
    const paging = { page: offset / 25 + 1, perPage: 25, limit: 25, offset, sort: "name", order: "asc" };
    const answer = await helper.list({ owner_id: 33 }, paging, false);
    assert.equal(answer.total, total);
    assert.equal(answer.total_pages, Math.max(1, Math.ceil(total / 25)));
    assert.equal(answer.rows.length, Math.min(size, 25));
    assert.equal(count.mock.callCount(), counts);
    assert.equal(list.mock.calls[0].arguments[1].limit, 26);
    assert.equal(paging.limit, 25);
    assert.equal(list.mock.calls[0].arguments[0].owner_id, 33);
  });
}

test("the lookahead row never causes an identity lookup", async t => {
  const records = Array.from({ length: 11 }, (_, i) => ({ id: i + 1, userid: i + 1, owner_row_id: i + 1 }));
  t.mock.method(queries, "list", async () => records);
  t.mock.method(queries, "count", async () => 11);
  const lookup = t.mock.method(identity, "forList", async () => null);
  const answer = await helper.list({ breed: "Retriever" }, { page: 1, perPage: 10, limit: 10, offset: 0 }, true);
  assert.equal(answer.rows.length, 10);
  assert.deepEqual(lookup.mock.calls[0].arguments[0], [1,2,3,4,5,6,7,8,9,10]);
});
