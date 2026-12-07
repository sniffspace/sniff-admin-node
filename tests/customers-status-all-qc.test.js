// Owner, 3 Dec 2026: the customer list shows EVERY account - active, deactivated and deleted - until a
// status is chosen (deleted and deactivated rows are then highlighted on screen). The three status
// choices still split that whole set: a deleted account is only ever "Deleted", whatever its switch says.
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildWhere } = require("../src/modules/customers/customers.queries");

const NOT_DELETED = "(u.is_deleted <> '1' OR u.is_deleted IS NULL)";

test("no status chosen: every customer is listed, deleted and deactivated ones included", () => {
  const { where } = buildWhere({ roll_ids: [6] });
  assert.match(where, /^\(u\.roll_id IN \(:customerRolls\) OR u\.roll_id = 0 OR u\.roll_id IS NULL\)$/, "only the customer rule is left");
  assert.doesNotMatch(where, /is_deleted/, "the default list must not hide deleted accounts");
  assert.doesNotMatch(where, /u\.active/, "nor deactivated ones");
});

test("Active: not deleted and switched on (an empty is_deleted is a live account)", () => {
  const { where } = buildWhere({ roll_ids: [6], status: "active" });
  assert.ok(where.includes(NOT_DELETED), where);
  assert.match(where, /u\.active = '1'/);
});

test("Deactivated: not deleted and switched off", () => {
  const { where } = buildWhere({ roll_ids: [6], status: "deactivated" });
  assert.ok(where.includes(NOT_DELETED), where);
  assert.match(where, /u\.active = '0'/);
});

test("Deleted: only an explicit '1', whatever the switch says", () => {
  const { where } = buildWhere({ roll_ids: [6], status: "deleted" });
  assert.match(where, /u\.is_deleted = '1'/);
  assert.doesNotMatch(where, /u\.active/);
  assert.ok(!where.includes(NOT_DELETED), where);
});

test("the status choice combines with the other filters instead of replacing them", () => {
  const { where, replacements } = buildWhere({ roll_ids: [6], status: "deleted", verified: "1", account_type: ["dog"] });
  assert.match(where, /u\.is_deleted = '1'/);
  assert.match(where, /u\.mobileverification = '1' AND u\.emailverification = '1'/);
  assert.match(where, /u\.account_type IN \(:accountTypes\)/);
  assert.deepEqual(replacements.accountTypes, ["dog"]);
});
