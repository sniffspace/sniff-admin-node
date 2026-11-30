// A filter must return exactly the rows the list labels that way (owner, 30 Nov 2026: "no mismatch
// anywhere"). The list shows "Email code" for every sign-in value that is not Google, Facebook or
// Apple, and "Personal" for every kind that is not business - so the filters must count those rows too.
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildWhere } = require("../src/modules/customers/customers.queries");

test("sign-in filter: Email code also matches rows with no or an unknown value, as the list labels them", () => {
  const emailOnly = buildWhere({ roll_ids: [6], sign_in: ["0"] });
  assert.match(emailOnly.where, /u\.sso IS NULL OR u\.sso NOT IN \('1', '2', '3'\)/);
  const google = buildWhere({ roll_ids: [6], sign_in: ["1"] });
  assert.match(google.where, /u\.sso IN \(:sso\)/);
  assert.doesNotMatch(google.where, /u.sso IS NULL/);
  assert.deepEqual(google.replacements.sso, ["1"]);
  const both = buildWhere({ roll_ids: [6], sign_in: ["0", "3"] });
  assert.match(both.where, /\(u\.sso IN \(:sso\) OR u\.sso IS NULL OR u\.sso NOT IN \('1', '2', '3'\)\)/);
  assert.deepEqual(both.replacements.sso, ["3"]);
});

test("kind filter: Personal is everything that is not business, as the list labels it", () => {
  assert.match(buildWhere({ roll_ids: [6], user_type: "2" }).where, /\(u\.user_type IS NULL OR u\.user_type <> '1'\)/);
  assert.match(buildWhere({ roll_ids: [6], user_type: "1" }).where, /u\.user_type = '1'/);
});

test("account filter: Not set reaches the accounts the list shows with a dash", () => {
  const none = buildWhere({ roll_ids: [6], account_type: ["none"] });
  assert.match(none.where, /u\.account_type IS NULL OR u\.account_type NOT IN \('dog', 'space', 'both'\)/);
  const mixed = buildWhere({ roll_ids: [6], account_type: ["dog", "none"] });
  assert.match(mixed.where, /\(u\.account_type IN \(:accountTypes\) OR u\.account_type IS NULL OR u\.account_type NOT IN \('dog', 'space', 'both'\)\)/);
  assert.deepEqual(mixed.replacements.accountTypes, ["dog"]);
  const dog = buildWhere({ roll_ids: [6], account_type: ["dog"] });
  assert.doesNotMatch(dog.where, /IS NULL OR u\.account_type NOT IN/);
});

test("the list accepts account_type=none and still refuses an unknown value", () => {
  const { list } = require("../src/modules/customers/customers.validator");
  assert.equal(list.validate({ account_type: "none" }).error, undefined);
  assert.ok(list.validate({ account_type: "cat" }).error);
});
