// Owner, 18 Dec 2026: searching the Bookings list for "96B" found nothing, although booking 50096B exists - the code
// was matched only from its start ("96B%"). The owner asked for full-text search in every module: every word typed
// must be found, anywhere inside a name, code or reference, in any order. SQL is stubbed here; NODE_ENV=test
// (tests/_setup.js) blocks the network, every send and every write.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const search = require("../src/helpers/search.helper");
const { sequelize } = require("../src/bootstrap/database");
const bq = require("../src/modules/bookings/bookings.queries");
const helper = require("../src/modules/bookings/bookings.helper");
const { identity } = require("../src/services/identity.service");

const { queries, buildWhere } = bq;
const PAGING = { page: 1, perPage: 25, sort: "id", order: "desc", limit: 25, offset: 0 };

test("the rule: cleaned, split into words, a leading # dropped before a code, at most five words", () => {
  assert.equal(search.cleanSearch("  #50096B   Big\tYard "), "50096B Big Yard");
  assert.deepEqual(search.searchWords("  Donna   #96B big "), ["Donna", "96B", "big"]);
  assert.deepEqual(search.searchWords("#hashtag"), ["#hashtag"], "a # in front of a word that is not a code is kept");
  assert.deepEqual(search.searchWords("a b c d e f g"), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(search.searchWords("Yard yard YARD"), ["Yard"], "the same word twice is asked once");
  assert.deepEqual(search.searchWords(""), []);
  assert.equal(search.anywhere("50%_x\\"), "%50\\%\\_x\\\\%", "LIKE wildcards typed by the admin are matched literally");
  assert.equal(search.isNumber("0096"), true);
  assert.equal(search.isNumber("96B"), false);
});

const saved = {};
beforeEach(() => {
  Object.assign(saved, { list: queries.list, search: identity.search, lookup: identity.lookup, query: sequelize.query });
  identity.lookup = async () => {
    throw new Error("a masked list must not ask the sign-in store");
  };
});
afterEach(() => {
  queries.list = saved.list;
  sequelize.query = saved.query;
  Object.assign(identity, { search: saved.search, lookup: saved.lookup });
  bq.forgetDeleted();
});

test("bookings: a code is matched anywhere - '96B' finds 50096B", () => {
  const one = buildWhere({ search: "96B", words: [{ text: "96B" }], word_codes: [[97, 98]] });
  assert.match(one.where, /\(b\.id IN \(:codeIds0\) OR b\.space_name LIKE :like0/);
  assert.deepEqual(one.replacements.codeIds0, [97, 98]);
  const many = buildWhere({ search: "5", words: [{ text: "5" }] });
  assert.match(many.where, /b\.booking_id LIKE :code0 OR b\.id = :num0/, "a word matching thousands of codes keeps the plain LIKE");
  assert.equal(many.replacements.code0, "%5%");
  assert.doesNotMatch(many.where, /space_name/, "a number is never a name scan");
});

test("bookings: every word must be found, in any field and any order", () => {
  const w = buildWhere({ search: "Donna Yard", words: [{ text: "Donna", people: [700] }, { text: "Yard", people: [] }], word_codes: [[], []] });
  const groups = w.where.split(" AND ");
  assert.equal(groups.length, 2, w.where);
  assert.match(groups[0], /b\.space_name LIKE :like0 COLLATE utf8mb4_unicode_ci OR b\.user_name LIKE :like0 COLLATE utf8mb4_unicode_ci OR b\.space_owner_name LIKE :like0 COLLATE utf8mb4_unicode_ci OR b\.user_id IN \(:people0\) OR b\.space_owner_id IN \(:people0\)/);
  assert.doesNotMatch(groups[1], /people1/, "a word nobody's name matched adds no empty id list");
  assert.deepEqual([w.replacements.like0, w.replacements.like1], ["%Donna%", "%Yard%"]);
});

test("bookings: the code ids are read with the code matched anywhere, one read per word", async () => {
  const seen = [];
  sequelize.query = async (sql, opts = {}) => {
    seen.push({ sql, r: opts.replacements });
    if (/FORCE INDEX \(idx_booking_space_covering\)/.test(sql)) return [[{ id: 97 }, { id: 98 }]];
    return [[]];
  };
  await queries.list({ search: "96B big", words: [{ text: "96B" }, { text: "big" }] }, PAGING);
  const codes = seen.filter((s) => /FORCE INDEX \(idx_booking_space_covering\)/.test(s.sql));
  assert.deepEqual(codes.map((s) => s.r.code), ["%96B%", "%big%"]);
  const page = seen.filter((s) => /FROM \(SELECT b\.id FROM dtm_booking b/.test(s.sql)).at(-1);
  assert.deepEqual(page.r.codeIds0, [97, 98]);
});

test("bookings: each word asks the identity index on its own; short numbers never do", async () => {
  const asked = [];
  let seen;
  identity.search = async (text) => {
    asked.push(text);
    return { ok: true, ids: text === "Evans" ? [700] : [] };
  };
  queries.list = async (filters) => {
    seen = filters;
    return { rows: [], total: 0, byStatus: [] };
  };
  await helper.list({ search: "Donna Evans 96" }, PAGING, false);
  assert.deepEqual(asked.sort(), ["Donna", "Evans"]);
  assert.deepEqual(seen.words, [{ text: "Donna", people: [] }, { text: "Evans", people: [700] }, { text: "96" }]);
  assert.equal(seen.search, "Donna Evans 96");
});

test("bookings: one word the identity index cannot answer still searches, with the notice", async () => {
  identity.search = async (text) => (text === "Evans" ? { ok: false, reason: "unreachable" } : { ok: true, ids: [] });
  queries.list = async () => ({ rows: [], total: 0, byStatus: [] });
  const out = await helper.list({ search: "Donna Evans" }, PAGING, false);
  assert.match(out.notice, /not available right now/);
});
