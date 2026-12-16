const test = require("node:test");
const assert = require("node:assert/strict");
const provisioning = require("../src/services/account-provisioning.service");
const welcome = require("../src/services/customer-welcome.service");
const customers = require("../src/modules/customers/customers.create");
const actor = { id: 15, authId: 26, permissions: ["customers.view", "customers.create"] };
const input = { email: "demo@example.test", firstname: "Sam", lastname: "Smith", mobile: "0412345678", is_newsletter: 1 };
const ok = { status: "1", type: "customer_created", code: 201, data: { id: 24 } };

test("a committed customer starts exactly one profile delivery, a conflict starts none", async t => {
  const order = [];
  const send = t.mock.method(welcome, "start", async () => { order.push("welcome"); });
  t.mock.method(provisioning, "provisionAccount", async () => {
    if (order.length) return { status: "0", code: 409 };
    order.push("committed");
    return ok;
  });
  assert.equal(await customers.createCustomer(input, actor), ok);
  assert.equal((await customers.createCustomer(input, actor)).code, 409);
  assert.deepEqual(order, ["committed", "welcome"]);
  assert.deepEqual(send.mock.calls[0].arguments, [24, 15, input]);
});

test("provider errors leave the new account usable without leaking provider details", async t => {
  t.mock.method(welcome, "start", async () => { throw Error("Private service details"); });
  t.mock.method(provisioning, "provisionAccount", async () => ok);
  const log = t.mock.method(console, "warn", () => {});
  assert.deepEqual(await customers.createCustomer(input, actor), ok);
  assert.equal(log.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(log.mock.calls[0].arguments), /Private|example|Smith/);
});

test("the test guard prevents even starting a delivery process", async t => {
  const start = t.mock.method(require("node:child_process"), "execFile", () => { throw Error("Unexpected dispatch"); });
  await welcome.start(24, 15, input);
  assert.equal(start.mock.callCount(), 0);
});
