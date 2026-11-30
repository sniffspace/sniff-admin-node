const { test } = require("node:test");
const assert = require("node:assert/strict");
const bank = require("../src/modules/customers/customers.bank");
const { queries } = require("../src/modules/customers/customers.queries");
const { sequelize } = require("../src/bootstrap/database");
const { identity } = require("../src/services/identity.service");
const log = require("../src/helpers/log.helper");
const body = { account_holder_name: "Example Host", bank_name: "Test Bank", bsb_code: "012345", account_number: "00123456", confirm_account_number: "00123456" };

test("host bank add and edit bind the account to its host and retain only the masked number locally", async t => {
  const writes = [], vault = [], logs = [];
  t.mock.method(queries, "one", async id => ({ id, account_type: "1", access_level: "front", is_deleted: "0" }));
  const { HOST_TYPES } = require("../src/modules/customers/customers.account");
  queries.one.mock.mockImplementation(async id => ({ id, account_type: HOST_TYPES[0], access_level: "front" }));
  t.mock.method(identity, "available", () => true);
  t.mock.method(identity, "bankWrite", async (...args) => { vault.push(args); return { ok: true }; });
  t.mock.method(log, "writeActivity", async row => logs.push(row));
  t.mock.method(sequelize, "transaction", async fn => fn ? fn({}) : { commit: async () => {} });
  t.mock.method(sequelize, "query", async (sql, { replacements: v }) => {
    if (sql.includes("GET_LOCK")) return [[{ got: 1 }]];
    if (sql.includes("RELEASE_LOCK")) return [[]];
    if (sql.startsWith("SELECT id, is_default") && sql.includes("FOR UPDATE")) return [[]];
    if (sql.startsWith("SELECT id, is_default")) return [v.id === 4 && v.bankId === 9 ? [{ id: 9, is_default: '1' }] : []];
    if (/^(INSERT|UPDATE)/.test(sql)) { writes.push(v); return [9, 1]; }
    throw new Error("Unexpected statement");
  });
  const validated = bank.schema.validate(body);
  assert.ifError(validated.error);
  const actor = { user: { id: 2 } };
  assert.equal((await bank.addBank(4, validated.value, actor)).code, 200);
  assert.equal((await bank.updateBank(4, 9, validated.value, actor)).code, 200);
  assert.equal((await bank.updateBank(5, 9, validated.value, actor)).code, 404);
  assert.equal(vault.length, 2);
  assert.ok(writes.some(v => v.primary === "1"));
  assert.ok(!JSON.stringify(writes).includes(body.account_number));
  assert.ok(!JSON.stringify(logs).includes(body.account_number));
  assert.ok(bank.schema.validate({ ...body, confirm_account_number: "555555" }).error);
});
