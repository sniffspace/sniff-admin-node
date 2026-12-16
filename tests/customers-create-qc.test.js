const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const app = require("../src/bootstrap/app");
const sessions = require("../src/modules/auth/auth.session");

const allowed = ["customers.view", "customers.create"];
const customer = {
  firstname: " Zoë ", lastname: "O’Donnell", email: " Alex@EXAMPLE.COM ", mobile: "0412 345 678",
  state: "nsw", user_type: "2", account_type: "dog",
};

/**
 * Supplies a signed-in administrator to the real middleware without a database.
 *
 * @param {object} t - Test context which restores the session stub.
 * @param {string[]} permissions - Grants for the current session.
 * @returns {object} Fixed authenticated actor.
 */
function signedIn(t, permissions = allowed) {
  const actor = { id: 29, permissions, authId: 72, user: { id: 29 } };
  t.mock.method(sessions, "resolveSession", async () => ({
    ok: true, admin: { id: actor.id, permissions }, authId: actor.authId, user: actor.user,
  }));
  return actor;
}

/**
 * Drives the real customer create route with a fixture token.
 *
 * @param {object} body - Submitted fields.
 * @returns {object} Supertest request.
 */
function create(body) {
  return request(app).post("/api/customers").set("Authorization", "Bearer fixture").send(body);
}

test("the create form supplies public validation rules without a customer lookup", async t => {
  signedIn(t);
  const response = await request(app).get("/api/customers/create-options").set("Authorization", "Bearer fixture").expect(200);
  assert.equal(response.body.success, "1");
  const { states, blocked_words, limits } = response.body.data;
  assert.equal(states.length, 8);
  assert.ok(states.some(state => state.value === "NSW"));
  assert.equal(limits.email, 191);
  assert.equal(limits.name, 50);
  assert.ok(blocked_words.name.includes("admin"));
  assert.ok(blocked_words.free_text.includes("government"));
  assert.equal(JSON.stringify(response.body).includes("@"), false);
});

test("anonymous requests and existing edit-only administrators cannot create customers", async t => {
  await request(app).post("/api/customers").send(customer).expect(401);
  signedIn(t, ["customers.edit", "customers.view"]);
  await create(customer).expect(403);
  await request(app).get("/api/customers/create-options").set("Authorization", "Bearer fixture").expect(403);
});

test("the create grant alone cannot bypass the Users access check", async t => {
  signedIn(t, ["customers.create"]);
  await create(customer).expect(403);
});

test("a submitted role, verification flag, proof bypass or invalid profile cannot reach provisioning", async t => {
  signedIn(t);
  const service = require("../src/services/account-provisioning.service");
  const provision = t.mock.method(service, "provisionAccount", async () => ({ status: "0", code: 503, message: "Unexpected provisioning." }));
  for (const [field, value] of [
    ["roll_id", 1], ["role", "admin"], ["active", "1"], ["emailverification", "1"], ["mobileverification", "1"],
    ["idverification", 1], ["isgreenidverified", 1], ["profile_completed", 1], ["kind", "admin"],
    ["firstname", "  "], ["firstname", "admin"], ["lastname", "support"], ["lastname", "<script>"],
    ["firstname", "a".repeat(48)], ["firstname", "é".repeat(24)], ["firstname", "a".repeat(51)], ["lastname", "a".repeat(51)], ["lastname", ""], ["mobile", ""],
    ["mobile", "1234"], ["mobile", "04123456789"], ["mobile", "0412+345+678"], ["state", "ZZ"], ["state", ""],
    ["email", "not-valid"], ["email", "x".repeat(192)], ["email", "a***@example.com"], ["user_type", "3"], ["account_type", "owner"],
    ["is_newsletter", -1], ["is_newsletter", 2], ["abn", "12345678901"], ["business_name", "Other"],
    ["verification_code", "12345"], ["verification_code", "1234567"], ["verification_code", "12345a"],
    ["verification_code", "032141"], ["challenge_id", "a".repeat(64)], ["challenge_id", "a".repeat(63)], ["challenge_id", "b".repeat(65)],
  ]) {
    const res = await create({ ...customer, [field]: value }).expect(400);
    assert.equal(res.body.data.field, field, JSON.stringify(res.body));
    assert.equal(res.body.success, "0");
  }
  assert.equal(provision.mock.callCount(), 0);
});

test("a business needs an eleven-digit ABN and safe business details", async t => {
  signedIn(t);
  const service = require("../src/services/account-provisioning.service");
  const provision = t.mock.method(service, "provisionAccount", async () => ({ status: "0", code: 503, message: "Unexpected provisioning." }));
  for (const [field, value] of [
    ["abn", "1234567890"], ["abn", "123456789012"], ["abn", "12345abc123"], ["abn", undefined],
    ["business_name", "a".repeat(101)], ["business_name", "government"], ["business_name", "<script>"],
  ]) {
    const res = await create({ ...customer, user_type: "1", abn: "01234567890", business_name: "South Lawn", [field]: value }).expect(400);
    assert.equal(res.body.data.field, field);
  }
  assert.equal(provision.mock.callCount(), 0);
});

test("the old customer challenge cannot send verification emails", async t => {
  signedIn(t);
  const service = require("../src/services/account-provisioning.service");
  const challenge = t.mock.method(service, "requestVerification", async () => ({ status: "1", data: {} }));
  await request(app).post("/api/customers/verification").set("Authorization", "Bearer fixture").send({ email: customer.email }).expect(404);
  assert.equal(challenge.mock.callCount(), 0);
});

test("the customer form respects the 191-character sign-in address limit", async t => {
  signedIn(t);
  const service = require("../src/services/account-provisioning.service");
  const provision = t.mock.method(service, "provisionAccount", async () => ({ status: "1", message: "Accepted", data: { id: 85 } }));
  for (const length of [190, 191, 192]) {
    const email = "a".repeat(60) + "@" + "b".repeat(60) + "." + "c".repeat(55) + "." + "d".repeat(length - 182) + ".com";
    assert.equal(email.length, length);
    const expected = length > 191 ? 400 : 200;
    await create({ ...customer, email }).expect(expected);
  }
  assert.equal(provision.mock.callCount(), 2);
});

test("the checked profile is provisioned as a customer only and consent defaults to off", async t => {
  const actor = signedIn(t);
  const service = require("../src/services/account-provisioning.service");
  const provision = t.mock.method(service, "provisionAccount", async () => ({ status: "1", message: "Created", type: "customer_created", data: { id: 85 } }));
  const result = await create(customer).expect(200);
  assert.deepEqual(result.body.data, { id: 85 });
  const [input, owner, options] = provision.mock.calls[0].arguments;
  assert.deepEqual(owner, actor);
  assert.equal("verification_code" in input, false);
  assert.equal(input.firstname, "Zoë");
  assert.equal(input.mobile, "0412345678");
  assert.equal(input.email, "alex@example.com");
  assert.deepEqual(options, { kind: "customer", columns: {
    state: "NSW", account_type: "dog", user_type: "2", business_name: "", abn: "", newsletter_subscribe: 0,
  } });
  for (const length of [49, 50]) {
    await create({ ...customer, firstname: "a".repeat(length - 3), lastname: "b".repeat(length), mobile: "+61412345678",
      user_type: "1", account_type: "both", abn: "01234567890", business_name: "C".repeat(length + 50), is_newsletter: 1 }).expect(200);
  }
  const business = provision.mock.calls.at(-1).arguments[2].columns;
  assert.deepEqual(business, { state: "NSW", account_type: "both", user_type: "1", business_name: "C".repeat(100), abn: "01234567890", newsletter_subscribe: 1 });
});

test("a duplicate mobile or unavailable identity service preserves the error envelope", async t => {
  signedIn(t);
  const service = require("../src/services/account-provisioning.service");
  let failure;
  t.mock.method(service, "provisionAccount", async () => failure);
  for (const [code, field] of [[409, "mobile"], [422, "firstname"], [503, "email"]]) {
    failure = { code, status: "0", type: "rejected", message: "Unable to create this customer.", data: { field } };
    const res = await create(customer).expect(code);
    assert.equal(res.body.success, "0");
    assert.equal(res.body.data.field, field);
    assert.equal(JSON.stringify(res.body).includes(customer.email), false);
  }
});
