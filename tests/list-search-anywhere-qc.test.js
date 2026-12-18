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

// Reviews (owner, 18 Dec 2026: the same rule in every module). The booking code was matched only whole, and the
// typed text only as one phrase.
const reviews = require("../src/modules/reviews/reviews.queries");
const reviewsHelper = require("../src/modules/reviews/reviews.helper");

test("reviews: a booking code is matched anywhere and every word must be found, in any field", () => {
  const { sql, params } = reviews.buildWhere({ words: [{ text: "96B" }, { text: "Donna", people: [700] }] });
  assert.equal(params.like0, "%96B%");
  assert.match(sql, /b\.booking_id LIKE :like0/, "'96B' finds 50096B");
  assert.match(sql, /r\.review_text LIKE :like0/);
  assert.match(sql, /sx\.name LIKE :like0/);
  assert.equal(params.num0, undefined, "a code is not an id");
  assert.match(sql, /\) AND \(/, "the two words are both required");
  assert.match(sql, /IN \(:people1\)/);
  assert.equal(params.people0, undefined);
});

test("reviews: a number word is also the review id exactly, never an id 'anywhere'", () => {
  const { sql, params } = reviews.buildWhere({ search: "500290" });
  assert.equal(params.num0, 500290);
  assert.match(sql, /r\.id = :num0/);
  assert.equal(params.like0, "%500290%");
  assert.doesNotMatch(sql, /r\.id LIKE/);
});

test("reviews: each word asks the identity index on its own; a word it cannot answer gives the notice", async () => {
  const asked = [];
  identity.search = async (text) => {
    asked.push(text);
    return text === "Evans" ? { ok: false, reason: "unreachable" } : { ok: true, ids: [701] };
  };
  const { filters, notice } = await reviewsHelper.toFilters({ search: "  Donna   Evans 96 " });
  assert.deepEqual(asked.sort(), ["Donna", "Evans"]);
  assert.equal(filters.search, "Donna Evans 96");
  assert.deepEqual(filters.words, [{ text: "Donna", people: [701] }, { text: "Evans" }, { text: "96" }]);
  assert.match(notice, /not available right now/);
});

// Finance lists: the ledger, SS Bank and host payouts (owner, 18 Dec 2026: the same rule in every module).
const ledger = require("../src/modules/finance/finance.ledger");
const sniffbank = require("../src/modules/finance/finance.sniffbank");
const payouts = require("../src/modules/finance/finance.payouts");

test("the rule's builder: one group per word, all required; a number also binds :num, people bind :people", () => {
  const out = search.wordGroups([{ text: "96B" }, { text: "500", people: [9] }], (w) => [`a LIKE ${w.like}`, ...(w.num ? [`id = ${w.num}`] : []), ...(w.people ? [`u IN (${w.people})`] : [])]);
  assert.equal(out.sql, "((a LIKE :like0) AND (a LIKE :like1 OR id = :num1 OR u IN (:people1)))");
  assert.deepEqual(out.replacements, { like0: "%96B%", like1: "%500%", num1: 500, people1: [9] });
  assert.deepEqual(search.wordGroups([], () => ["x"]), { sql: "", replacements: {} });
});

test("ledger: a booking code is matched anywhere and every word must be found", async () => {
  identity.search = async (text) => ({ ok: true, ids: text === "Donna" ? [701] : [] });
  const w = await ledger.whereOf({ search: " #50096B  Donna " });
  assert.equal(w.replacements.like0, "%50096B%");
  assert.match(w.sql, /t\.booking_id LIKE :like0/);
  assert.doesNotMatch(w.sql, /:code\b/, "no code-from-start match any more");
  assert.match(w.sql, /\) AND \(/);
  assert.match(w.sql, /t\.userid IN \(:people1\)/);
  assert.match(w.sql, /u\.firstname LIKE :like1/);
  assert.equal(w.notice, null);
  const n = await ledger.whereOf({ search: "777" });
  assert.match(n.sql, /t\.userid = :num0 OR t\.id = :num0/);
});

test("SS Bank: guests and movements need every word; a number is an id, a name is asked word by word", async () => {
  const asked = [];
  identity.search = async (text) => {
    asked.push(text);
    return { ok: true, ids: [702] };
  };
  const g = await sniffbank.searchWhere("Donna 77", "x.userid");
  assert.match(g.sql, /^ AND \(\(/);
  assert.match(g.sql, /u\.firstname LIKE :like0/);
  assert.match(g.sql, /x\.userid IN \(:people0\)/);
  assert.match(g.sql, /x\.userid = :num1/);
  assert.deepEqual(asked, ["Donna"], "a short number never asks the identity index");
  const m = await sniffbank.movementWhere({ search: "refund 500" });
  assert.match(m.sql, /t\.description LIKE :like0/);
  assert.match(m.sql, /t\.booking_id = :num1 OR t\.userid = :num1 OR t\.id = :num1/);
  assert.match(m.sql, /\) AND \(/);
});

test("host payouts: a host is kept only when every word matches them", async () => {
  identity.search = async (text) => ({ ok: true, ids: text === "Evans" ? [11, 12] : [] });
  sequelize.query = async (sql, opts) => {
    const r = opts.replacements;
    if (/firstname LIKE/.test(sql)) return [r.like === "%Donna%" ? [{ id: 12 }, { id: 13 }] : []];
    if (/accountid = :num/.test(sql)) return [r.num === 12 ? [{ id: 12 }] : []];
    return [[]];
  };
  assert.deepEqual(await payouts.hostsMatching([11, 12, 13, 14], "Donna Evans"), { ids: [12], notice: null });
  assert.deepEqual(await payouts.hostsMatching([11, 12, 13, 14], "Evans 12"), { ids: [12], notice: null });
  assert.deepEqual(await payouts.hostsMatching([11, 12], ""), { ids: [11, 12], notice: null });
});

// A space's calendar bookings (owner, 18 Dec 2026): the booking number was matched only from its start, and a code
// with a letter ("96B") was taken for a guest's name.
const calendarBookings = require("../src/modules/spaces/calendar/calendar.bookings");

test("space calendar: '96B' is a booking code matched anywhere, and every word must be found", async () => {
  identity.search = async (text) => ({ ok: true, ids: text === "Donna" ? [703] : [] });
  const w = await calendarBookings.searchWhere("#96B Donna");
  assert.equal(w.params.like0, "%96B%");
  assert.match(w.sql, /b\.booking_id LIKE :like0/);
  assert.match(w.sql, /u\.firstname LIKE :like1/);
  assert.match(w.sql, /b\.user_id IN \(:people1\)/);
  assert.match(w.sql, /\) AND \(/);
  assert.equal(w.notice, null);
  const n = await calendarBookings.searchWhere("50%");
  assert.equal(n.params.like0, "%50\\%%", "a % typed is matched as a %, never as '${c}'");
  const id = await calendarBookings.searchWhere("096");
  assert.equal(id.params.like0, "%096%", "'096' finds 50096");
  assert.match(id.sql, /b\.id = :num0/);
  assert.deepEqual(await calendarBookings.searchWhere(""), { sql: "", params: {}, notice: null });
});

// Spaces (owner, 18 Dec 2026): "Yard Bondi" was one phrase, so a space named Big Yard in Bondi was not found.
const spacesQ = require("../src/modules/spaces/spaces.queries");
const spacesHelper = require("../src/modules/spaces/spaces.helper");

test("spaces: every word must be found, each in any of the eight fields; a number is also the space id exactly", () => {
  const w = spacesQ.buildWhere({ words: [{ text: "Yard" }, { text: "Bondi", people: [9] }, { text: "565" }] });
  assert.equal(w.replacements.like0, "%Yard%");
  assert.equal((w.where.match(/LIKE :like1 COLLATE utf8mb4_unicode_ci/g) || []).length, 8, "name, suburb, postcode, state, address, street, city, host first name");
  assert.match(w.where, /s\.userid IN \(:people1\)/);
  assert.match(w.where, /s\.id = :num2 OR s\.space_id = :num2/);
  assert.equal(w.replacements.num0, undefined);
  assert.match(w.where, /\) AND \(/);
  assert.equal(spacesQ.buildWhere({ search: "50%_off" }).replacements.like0, "%50\\%\\_off%");
});

test("spaces: each word asks the identity index on its own", async () => {
  const asked = [];
  identity.search = async (text) => {
    asked.push(text);
    return { ok: true, ids: text === "Evans" ? [501] : [] };
  };
  const { filters, notice } = await spacesHelper.toFilters({ search: " Big  Evans " });
  assert.deepEqual(asked.sort(), ["Big", "Evans"]);
  assert.deepEqual(filters.words, [{ text: "Big", people: [] }, { text: "Evans", people: [501] }]);
  assert.equal(filters.search, "Big Evans");
  assert.equal(notice, null);
});

// Guest injury reports (owner, 18 Dec 2026): the search was one phrase across the reference, booking, space, guest name
// and email.
const incidents = require("../src/modules/incidents/incidents.service");

test("incident reports: every word must be found, each in any field; a number is also the report id", () => {
  const w = incidents.filters({ search: "#096 Yard" });
  assert.equal(w.values.like0, "%096%");
  assert.match(w.where, /r\.booking_number LIKE :like0/);
  assert.match(w.where, /r\.id = :num0/);
  assert.match(w.where, /r\.space_name LIKE :like1 COLLATE utf8mb4_unicode_ci/);
  assert.match(w.where, /r\.guest_email LIKE :like1/);
  assert.match(w.where, /\) AND \(/);
  assert.equal(incidents.filters({ search: "50%" }).values.like0, "%50\\%%");
  assert.equal(incidents.filters({}).where, "1=1");
});

// Media, the page builder's library, pictures, redirects and pages, and the Pages directory (owner, 18 Dec 2026): each
// searched the typed text as one phrase.
const mediaHelper = require("../src/modules/media/media.helper");
const builderLibrary = require("../src/modules/builder/builder.library");
const builderMedia = require("../src/modules/builder/builder.media");
const builderRedirects = require("../src/modules/builder/builder.redirects");
const builderPages = require("../src/modules/builder/builder.pages");
const pagesDirectory = require("../src/modules/pages/pages.directory");
const pagesList = require("../src/modules/pages/pages.list");
const BUILDER_PAGING = { page: 1, perPage: 25, offset: 0, limit: 25, sort: "name", order: "asc" };

/** Captures every query a list sends and answers it with no rows. */
const captureSql = () => {
  const seen = [];
  sequelize.query = async (sql, opts = {}) => {
    seen.push({ sql, replacements: opts.replacements || {} });
    return /COUNT\(/i.test(sql) ? [[{ total: 0, n: 0 }]] : [[]];
  };
  return seen;
};

/** Asserts that a WHERE needs both words, each matched anywhere in the given columns. */
const needsBoth = (sql, replacements, columns, label) => {
  assert.equal(replacements.like0, "%about%", label);
  assert.equal(replacements.like1, "%us%", label);
  for (const column of columns) {
    assert.ok(sql.includes(`${column} LIKE :like0`), `${label}: ${column} for the first word`);
    assert.ok(sql.includes(`${column} LIKE :like1`), `${label}: ${column} for the second word`);
  }
  assert.match(sql, /\) AND \(/, `${label}: both words are required`);
  assert.doesNotMatch(sql, /:search\b/, `${label}: no single-phrase binding left`);
};

test("builder library, pictures and redirects: every word must be found, in any of their fields", () => {
  const lib = builderLibrary.listQuery("component", { search: "us about" }, BUILDER_PAGING);
  needsBoth(lib.countSql, { like0: lib.replacements.like1, like1: lib.replacements.like0 }, ["p.name", "p.entry_key"], "library");
  const pic = builderMedia.listQuery({ search: "about us" }, BUILDER_PAGING);
  needsBoth(pic.countSql, pic.replacements, ["title", "alt_text"], "pictures");
  const red = builderRedirects.listQuery({ search: "about us" }, BUILDER_PAGING);
  needsBoth(red.countSql, red.replacements, ["r.from_path", "r.to_path", "p.name", "p.slug"], "redirects");
});

test("media, builder pages and the Pages directory: every word must be found; a number is also the media id", async () => {
  let seen = captureSql();
  await mediaHelper.list({ search: "about us" }, { limit: 25, offset: 0, sort: "id", order: "desc", page: 1, perPage: 25 });
  needsBoth(seen[0].sql, seen[0].replacements, ["name"], "media");
  seen = captureSql();
  await mediaHelper.list({ search: "12" }, { limit: 25, offset: 0, sort: "id", order: "desc", page: 1, perPage: 25 });
  assert.match(seen[0].sql, /name LIKE :like0 OR id = :num0/);
  seen = captureSql();
  await builderPages.list({ search: "about us" }, BUILDER_PAGING);
  needsBoth(seen[0].sql, seen[0].replacements, ["p.name", "p.slug"], "builder pages");
  seen = captureSql();
  await pagesDirectory.directory({ search: "about us" }, { limit: 25, offset: 0, sort: "position", order: "asc" });
  needsBoth(seen[0].sql, seen[0].replacements, ["page_name", "page_path", "screen_key"], "pages directory");
});

test("Pages list: a row is kept only when every word is in its name, key or address", () => {
  const rows = [{ name: "Privacy policy", key: "privacy", path: "/privacy-policy", group: "Legal" }];
  assert.equal(pagesList.filterRows(rows, { search: "policy privacy" }).length, 1, "any order");
  assert.equal(pagesList.filterRows(rows, { search: "policy terms" }).length, 0, "every word");
  assert.equal(pagesList.filterRows(rows, { search: "  PRIVACY  " }).length, 1);
});

/* ---------------- the pickers: list filters (/api/options), chat and the dashboard map ---------------- */

const couponsHelper = require("../src/modules/coupons/coupons.helper");
const chatHelper = require("../src/modules/chat/chat.helper");
const dashboardQueries = require("../src/modules/dashboard/dashboard.queries");

/** Returns the one statement that reads the rows (not the COUNT) from captured SQL. */
const rowsRead = (seen, from) => seen.find((s) => s.sql.includes(from) && !/COUNT\(/i.test(s.sql));

test("filter pickers (customers, hosts): every word must be found; a word of digits is also inside the customer number", async () => {
  identity.search = async (text) => ({ ok: true, ids: text === "Evans" ? [901] : [] });
  let seen = captureSql();
  await couponsHelper.options("customers", { search: "Donna 12" });
  let read = rowsRead(seen, "FROM dtm_user u");
  assert.equal(read.replacements.like0, "%Donna%");
  assert.equal(read.replacements.like1, "%12%");
  assert.ok(read.sql.includes("u.firstname LIKE :like0 COLLATE utf8mb4_unicode_ci"));
  assert.ok(read.sql.includes("u.firstname LIKE :like1 COLLATE utf8mb4_unicode_ci"));
  assert.ok(read.sql.includes("CAST(u.id AS CHAR) LIKE :like1"), "a number is still found inside the customer number, as before");
  assert.ok(!read.sql.includes("CAST(u.id AS CHAR) LIKE :like0"), "a name word is not matched against the number");
  assert.match(read.sql, /\) AND \(/);
  assert.doesNotMatch(read.sql, /:search\b/);

  seen = captureSql();
  await couponsHelper.options("hosts", { search: "Donna Evans" });
  read = rowsRead(seen, "FROM dtm_user u");
  assert.ok(read.sql.includes("u.id IN (:people1)"), "a surname word is found through the sign-in index");
  assert.deepEqual(read.replacements.people1, [901]);
});

test("filter pickers: the notice still shows when the sign-in index cannot answer, or answers in part", async () => {
  captureSql();
  identity.search = async () => ({ ok: false });
  let res = await couponsHelper.options("customers", { search: "Evans" });
  assert.equal(res.notice, "Identity search is temporarily unavailable. First name and customer number still work.");
  identity.search = async () => ({ ok: true, ids: [901], partial: true });
  res = await couponsHelper.options("customers", { search: "Evans" });
  assert.equal(res.notice, "Identity search is temporarily unavailable. First name and customer number still work.");
});

test("filter picker (spaces): every word must be found in any of the eight space fields; a number is also the space id", async () => {
  let seen = captureSql();
  await couponsHelper.options("spaces", { search: "Yard Bondi" });
  let read = rowsRead(seen, "FROM dtm_spaces s");
  for (const column of ["s.name", "s.suburb", "s.postcode", "s.state", "s.address", "s.streetName", "s.city", "u.firstname"]) {
    assert.ok(read.sql.includes(`${column} LIKE :like0 COLLATE utf8mb4_unicode_ci`), column);
    assert.ok(read.sql.includes(`${column} LIKE :like1 COLLATE utf8mb4_unicode_ci`), column);
  }
  assert.match(read.sql, /\) AND \(/);
  assert.doesNotMatch(read.sql, /:phrase\b/);
  seen = captureSql();
  await couponsHelper.options("spaces", { search: "12 Yard" });
  read = rowsRead(seen, "FROM dtm_spaces s");
  assert.ok(read.sql.includes("s.id = :num0 OR s.space_id = :num0"));
  assert.equal(read.replacements.num0, 12);
});

test("chat pickers and the message search: every word must be found", async () => {
  identity.search = async () => ({ ok: true, ids: [] });
  let seen = captureSql();
  await chatHelper.participantOptions("guests", { search: "Donna 12" });
  let read = rowsRead(seen, "FROM dtm_user u");
  for (const i of [0, 1]) {
    assert.ok(read.sql.includes(`u.firstname LIKE :like${i} COLLATE utf8mb4_unicode_ci`));
    assert.ok(read.sql.includes(`CAST(u.id AS CHAR) LIKE :like${i}`), "chat keeps matching a number inside the customer number");
  }
  assert.match(read.sql, /\) AND \(/);

  seen = captureSql();
  await chatHelper.spaceOptions({ search: "Yard Bondi" });
  read = rowsRead(seen, "FROM dtm_spaces s");
  for (const column of ["s.name", "s.suburb", "s.state", "s.postcode"]) {
    assert.ok(read.sql.includes(`${column} LIKE :like0 COLLATE utf8mb4_unicode_ci`), column);
    assert.ok(read.sql.includes(`${column} LIKE :like1 COLLATE utf8mb4_unicode_ci`), column);
  }
  assert.match(read.sql, /\) AND \(/);

  seen = captureSql();
  await chatHelper.bookingOptions({ search: "96B Yard" });
  read = rowsRead(seen, "FROM dtm_booking b");
  assert.ok(read.sql.includes("b.booking_id LIKE :like0"));
  assert.ok(read.sql.includes("b.space_name LIKE :like1 COLLATE utf8mb4_unicode_ci"));
  assert.equal(read.replacements.like0, "%96B%");
  assert.match(read.sql, /\) AND \(/);

  seen = [];
  sequelize.query = async (sql, opts = {}) => {
    seen.push({ sql, replacements: opts.replacements || {} });
    if (sql.includes("FROM dtm_chat_master WHERE id = :id")) return [[{ id: 1, dog_owner_id: 2, space_owner_id: 3 }]];
    return [[]];
  };
  await chatHelper.messages(1, { search: "running late", includeSpaceTime: false });
  read = seen.find((s) => s.sql.includes("r.chat_text"));
  assert.ok(read.sql.includes("r.chat_text LIKE :like0 COLLATE utf8mb4_unicode_ci"));
  assert.ok(read.sql.includes("r.chat_text LIKE :like1 COLLATE utf8mb4_unicode_ci"));
  assert.deepEqual([read.replacements.like0, read.replacements.like1], ["%running%", "%late%"]);
});

test("dashboard space map: every word must be found in a space's name, suburb, state, postcode or number", async () => {
  let seen = captureSql();
  await dashboardQueries.mapSites({ stateSpellings: undefined, search: "Yard Bondi" });
  for (const read of [seen[0]]) {
    for (const column of ["s.name", "s.suburb", "s.state", "s.postcode"]) {
      assert.ok(read.sql.includes(`${column} LIKE :like0 COLLATE utf8mb4_unicode_ci`), column);
      assert.ok(read.sql.includes(`${column} LIKE :like1 COLLATE utf8mb4_unicode_ci`), column);
    }
    assert.ok(read.sql.includes("s.space_id LIKE :like0"));
    assert.match(read.sql, /\) AND \(/);
    assert.doesNotMatch(read.sql, /:search\b/);
  }
  seen = captureSql();
  await dashboardQueries.mapRecords({ stateSpellings: undefined, search: "Yard Bondi", revealed: false, page: 1, perPage: 25 });
  assert.ok(seen.every((read) => !/:search\b/.test(read.sql)));
  assert.ok(seen[0].sql.includes("s.name LIKE :like1 COLLATE utf8mb4_unicode_ci"));
  assert.equal(seen[0].replacements.like1, "%Bondi%");
});
