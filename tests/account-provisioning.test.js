const { test, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const models = require("../src/models");
const locks = require("../src/helpers/lock.helper");
const log = require("../src/helpers/log.helper");
const laravel = require("../src/services/laravel.service");
const { identity } = require("../src/services/identity.service");
const service = require("../src/services/account-provisioning.service");

const actor = { id: 43, authId: 47, permissions: ["customers.view", "customers.create", "admins.view", "admins.edit"], user: { id: 43 } };
const customer = { kind: "customer", columns: { state: "NSW", account_type: "dog", user_type: "2", newsletter_subscribe: 0 } };
const admin = { kind: "admin", authoriseRole: async () => null };
const profile = { firstname: "Pat", lastname: "Donnelly", mobile: "0412345678", countrycode: "AU" };
let email, code, remoteId, main, logs, register, fail, rolledBack, seq = 0;

beforeEach(() => {
  email = `account${++seq}@example.test`;
  code = remoteId = main = register = fail = rolledBack = null;
  logs = [];
  // Same address or phone must wait for the first registration to finish before rechecking duplicates.
  const pending = new Map();
  mock.method(locks, "withNamedLocks", async (keys, _message, work) => {
    const result = Promise.all(keys.map(key => pending.get(key))).then(() => work());
    for (const key of keys) pending.set(key, result);
    return result;
  });
  mock.method(identity, "mobileOwners", async () => ({ ok: true, ids: [] }));
  mock.method(models.Roll, "findOne", async () => ({ id: 6, access_level: "front" }));
  mock.method(models.tx, "run", async work => {
    try { return await work({ LOCK: { UPDATE: "UPDATE" } }); }
    catch (error) { rolledBack = true; throw error; }
  });
  mock.method(sequelize.getQueryInterface(), "bulkInsert", async (table, [values]) => {
    assert.equal(table, "dtm_user");
    main = values;
    return 811;
  });
  const { configuration } = require("./provisioning-store.fixture").storage();
  mock.method(sequelize, "query", async (sql, options) => {
    if (sql.includes("dtm_configuration")) return configuration(sql, options);
    assert.ok(options.transaction);
    if (sql.startsWith("SELECT")) return [[]];
    assert.match(sql, /^UPDATE dtm_user SET accountid/);
    assert.equal(options.replacements.accountid, "100811");
    return [1];
  });
  mock.method(log, "writeActivity", async event => logs.push(event));
  mock.method(laravel.client, "postForm", async (path, fields) => {
    if (fail === path) return { ok: false, reason: "network" };
    let body;
    if (path === "/api/reactexistmail") {
      body = remoteId ? { status: "1", flag: "exist", data: { userid: String(remoteId), email, lastname: profile.lastname, mobile: profile.mobile } } : { status: "0", flag: "not", message: "Email not found" };
    } else if (path === "/api/register") {
      register = fields;
      remoteId = fail === "other" ? 844 : fields.userid;
      body = { status: "success", data: { email } };
    } else if (path === "/api/updateEmailVerification") {
      assert.equal(Number(fields.userid), 811);
      body = { status: "1" };
    } else if (path === "/api/checkemail") {
      assert.equal(fields.email, email);
      body = { status: "1", flag: "exist", data: { id: String(remoteId), emailverification: "1" } };
    } else throw new Error("Unexpected identity request");
    return { ok: true, httpStatus: 200, body };
  });
});
afterEach(() => mock.restoreAll());

/**
 * Replaces the transport so only the test can read the challenge.
 * @returns {Promise<object>} Admin creation fields with the single-use challenge.
 */
async function verifiedAdmin() {
  mock.method(service.delivery, "send", async (_email, value) => { code = value; return true; });
  const answer = await service.requestVerification(email, actor, "admin");
  assert.equal(answer.status, "1");
  assert.equal(answer.data.expires_in_seconds, 600);
  assert.match(answer.data.challenge_id, /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(answer.data).sort(), ["challenge_id", "expires_in_seconds", "resend_after_seconds"]);
  assert.match(code, /^\d{6}$/);
  return { ...profile, email, verification_code: code, challenge_id: answer.data.challenge_id, password: "Sample-Password-923", roll_id: 73 };
}

test("blocked sends and missing permissions never reach the mail API", async () => {
  const sent = mock.method(laravel, "sendEmail", async () => { throw new Error("Unexpected mail"); });
  assert.equal((await service.requestVerification(email, { ...actor, permissions: ["customers.view"] }, "customer")).code, 403);
  assert.equal((await service.requestVerification(email, actor, "admin")).code, 503);
  assert.equal(sent.mock.callCount(), 0);
  assert.equal(main, null);
});

test("customer creation never issues a code and still requires both permissions", async () => {
  const transport = mock.method(service.delivery, "send", async () => true);
  assert.equal((await service.requestVerification(email, actor, "customer")).code, 403);
  for (const permissions of [["customers.view"], ["customers.create"], ["admins.view", "admins.edit"]]) {
    assert.equal((await service.provisionAccount({ ...profile, email }, { ...actor, permissions }, customer)).code, 403);
  }
  assert.equal(transport.mock.callCount(), 0);
  assert.equal(laravel.client.postForm.mock.callCount(), 0);
  assert.equal(main, null);
});

test("admin creation still requires an email code even with valid role authorisation", async () => {
  const input = { ...profile, email, password: "Sample-Password-923", roll_id: 73 };
  assert.equal((await service.provisionAccount(input, actor, admin)).code, 422);
  assert.equal(main, null);
});

test("admin proof is bound to the account and session, with attempts and resend bounded", async () => {
  const input = await verifiedAdmin();
  assert.equal((await service.requestVerification(email, actor, "admin")).code, 429);
  for (const [details, session] of [
    [input, { ...actor, authId: 72 }], [input, { ...actor, id: 99 }],
    [{ ...input, email: "another@example.test" }, actor],
  ]) assert.equal((await service.provisionAccount(details, session, admin)).status, "0");
  for (let n = 0; n < 5; n++) {
    const wrong = code === "000000" ? "999999" : "000000";
    assert.equal((await service.provisionAccount({ ...input, verification_code: wrong }, actor, admin)).status, "0");
  }
  assert.equal((await service.provisionAccount(input, actor, admin)).status, "0");
  assert.equal(main, null);
});

test("direct customer creation writes one masked profile without asserting ownership or sending messages", async () => {
  const input = { ...profile, email };
  const options = { ...customer, columns: { ...customer.columns, roll_id: 1, is_2fa_enable: "1", password: "invalid",
    created_by: 1, emailverification: "1", mobileverification: "1", idverification: "1", isgreenidverified: "1",
    two_fa_onboarding_status: "disabled", biometric_onboarding_status: "skipped", terms_accepted: "1" } };
  const transport = mock.method(service.delivery, "send", async () => true);
  const result = await Promise.all([service.provisionAccount(input, actor, options), service.provisionAccount(input, actor, options)]);
  assert.deepEqual(result.map(x => x.status).sort(), ["0", "1"]);
  assert.equal(result.find(x => x.status === "0").code, 409);
  assert.equal(sequelize.getQueryInterface().bulkInsert.mock.callCount(), 1);
  assert.equal(transport.mock.callCount(), 0);
  assert.deepEqual(laravel.client.postForm.mock.calls.map(call => call.arguments[0]), [
    "/api/reactexistmail", "/api/register", "/api/reactexistmail", "/api/reactexistmail",
  ]);
  assert.deepEqual(result.find(x => x.status === "1").data, { id: 811 });
  assert.equal(main.roll_id, 6);
  assert.equal(main.profile_completed, "1");
  assert.ok(main.profile_completed_at);
  assert.equal(main.state, "NSW");
  assert.equal(main.newsletter_subscribe, 0);
  assert.equal(main.created_by, actor.id);
  assert.equal(main.active, "1");
  assert.equal(main.emailverification, "0");
  assert.equal(main.mobileverification, "0");
  assert.equal(main.idverification, "0");
  assert.equal(main.isgreenidverified, "0");
  assert.equal(main.is_firstlogin, "0");
  assert.equal(main.two_fa_onboarding_status, "pending");
  assert.equal(main.biometric_onboarding_status, "pending");
  assert.equal(main.two_fa_enabled, 0);
  assert.equal(Object.hasOwn(main, "terms_accepted"), false);
  assert.equal(main.is_2fa_enable, "0");
  assert.equal(register.signupEmail, email);
  assert.equal(register.mobile, profile.mobile);
  assert.equal(register.signupLname, profile.lastname);
  assert.equal(Object.hasOwn(register, "signupPass"), false);
  assert.equal(Object.hasOwn(register, "emailverification"), false);
  assert.equal(main.password, "", "strict SQL requires the same empty password as a visitor sign-up");
  assert.equal(logs.length, 1);
  for (const secret of [email, profile.lastname, profile.mobile]) {
    assert.equal(JSON.stringify([main, result, logs]).includes(secret), false);
  }
});

test("an explicit customer newsletter choice is recorded without contacting a mailing provider", async () => {
  const result = await service.provisionAccount({ ...profile, email, is_newsletter: 1 }, actor,
    { ...customer, columns: { ...customer.columns, newsletter_subscribe: 1 } });
  assert.equal(result.status, "1");
  assert.equal(main.newsletter_subscribe, 1);
  assert.deepEqual(laravel.client.postForm.mock.calls.map(call => call.arguments[0]), ["/api/reactexistmail", "/api/register", "/api/reactexistmail"]);
});

test("an existing email is never promoted and identity outages never fall through to a new row", async () => {
  remoteId = 599;
  assert.equal((await service.requestVerification(email, actor, "admin")).code, 409);
  assert.equal((await service.provisionAccount({ ...profile, email }, actor, customer)).code, 409);
  remoteId = null;
  fail = "/api/reactexistmail";
  assert.equal((await service.requestVerification(email, actor, "admin")).code, 503);
  assert.equal((await service.provisionAccount({ ...profile, email }, actor, customer)).code, 503);
  assert.equal(main, null);
});

test("a duplicate appearing between verification and creation stops the insert", async () => {
  const input = await verifiedAdmin();
  remoteId = 49;
  assert.equal((await service.provisionAccount(input, actor, admin)).code, 409);
  assert.equal(main, null);
  assert.equal(register, null);
});

test("a linked mobile cannot be used to create a customer", async () => {
  const input = { ...profile, email };
  identity.mobileOwners.mock.mockImplementation(async () => ({ ok: true, ids: [49] }));
  const result = await service.provisionAccount(input, actor, customer);
  assert.equal(result.code, 409);
  assert.equal(result.data.field, "mobile");
  assert.equal(main, null);
});

test("mobile lookup outages fail closed without an insert", async () => {
  const input = { ...profile, email };
  identity.mobileOwners.mock.mockImplementation(async () => ({ ok: false }));
  assert.equal((await service.provisionAccount(input, actor, customer)).code, 503);
  assert.equal(main, null);
});

test("only the identity store gets the admin password and the local role is explicitly authorised", async () => {
  const input = await verifiedAdmin();
  const authoriseRole = mock.fn(async () => null);
  const result = await service.provisionAccount(input, actor, { kind: "admin", authoriseRole });
  assert.equal(result.code, 201);
  assert.equal(authoriseRole.mock.callCount(), 1);
  assert.equal(authoriseRole.mock.calls[0].arguments[0], 73);
  assert.equal(main.roll_id, 73);
  assert.equal(main.password, "", "the local account cannot contain the administrator's password");
  assert.equal(main.is_2fa_enable, "1");
  assert.equal(main.emailverification, "1");
  assert.deepEqual(laravel.client.postForm.mock.calls.slice(-2).map(call => call.arguments[0]),
    ["/api/updateEmailVerification", "/api/checkemail"]);
  assert.equal(main.newsletter_subscribe, 0);
  assert.equal(register.roll_id, 6);
  assert.equal(register.signupPass, input.password);
  assert.equal(register.sso, "0");
  assert.equal(JSON.stringify([main, logs, result]).includes(input.password), false);
  assert.equal(JSON.stringify([main, logs, result]).includes(input.challenge_id), false);
  assert.equal((await service.provisionAccount(input, actor, admin)).code, 422);
});

test("an expired challenge cannot create an account", async () => {
  const input = await verifiedAdmin();
  const expired = Date.now() + 600001;
  mock.method(Date, "now", () => expired);
  assert.equal((await service.provisionAccount(input, actor, admin)).code, 422);
  assert.equal(main, null);
});

for (const failure of ["/api/register", "other", "/api/updateEmailVerification"]) {
  test(`a failed or mismatched identity rolls back the local row (${failure})`, async () => {
    const adminOnly = failure === "/api/updateEmailVerification";
    const input = adminOnly ? await verifiedAdmin() : { ...profile, email };
    fail = failure;
    assert.equal((await service.provisionAccount(input, actor, adminOnly ? admin : customer)).status, "0");
    assert.equal(rolledBack, true);
    assert.equal(logs.length, 0);
  });
}
