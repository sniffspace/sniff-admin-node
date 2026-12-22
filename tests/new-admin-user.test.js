const { test, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const app = require("../src/bootstrap/app");
const session = require("../src/modules/auth/auth.session");
const { PERMISSIONS } = require("../src/config/permissions");
const models = require("../src/models");
const access = require("../src/modules/access/access.helper");
const provisioning = require("../src/services/account-provisioning.service");
const picker = require("../src/modules/coupons/coupons.helper");
const gate = require("../src/services/identity-access.service");
const fakeDb = require("./_fake-db");
const body = {
  firstname: "Anne-Marie", lastname: "O'Neill", email: " New.Admin@example.test ", roll_id: 4,
  password: "Example-Only-123", challenge_id: "a".repeat(64), verification_code: "934567",
};
let db, admin;
const post = (endpoint, input) => request(app).post("/api/admins" + endpoint).set("Authorization", "Bearer example").send(input);
const candidates = () => request(app).get("/api/admins/candidates?search=ann").set("Authorization", "Bearer example");
beforeEach(() => {
  db = fakeDb.install({
    Roll: [
      { id: 1, name: "Full", access_level: "all", access_type: "all" },
      { id: 2, name: "Customer", access_level: "front", access_type: "all" },
      { id: 4, name: "Staff", access_level: "admin", access_type: "selected" },
    ],
    ModuleAction: [], RollAction: [],
    User: [
      { id: 13, roll_id: 2, is_deleted: "0", active: "1", emailverification: "0" },
      { id: 14, roll_id: 2, is_deleted: "0", active: "1", emailverification: "1" },
    ],
  });
  admin = { id: 98, role: { id: 9 }, permissions: ["admins.view", "admins.edit"] };
  mock.method(session, "resolveSession", async () => ({ ok: true, admin, authId: 83, user: { id: 98 } }));
  mock.method(provisioning, "requestVerification", async () => ({ status: "1", code: 200, type: "email_verification", message: "Sent", data: { challenge_id: "a".repeat(64) } }));
  mock.method(provisioning, "provisionAccount", async (input, actor, options) => {
    const denied = await options.authoriseRole(input.roll_id, actor, { LOCK: { UPDATE: "UPDATE" } });
    return denied || { status: "1", code: 201, type: "admin_created", message: "Created", data: { id: 771 } };
  });
  mock.method(gate, "isRevealed", () => false);
  mock.method(picker, "options", async (_kind, _query, show) => ({
    rows: [13, 14].map(id => ({ id, label: "Ann", detail: show ? "ann@example.test" : "a**@e******.test" })),
    notice: null, identity_revealed: show,
  }));
});
afterEach(() => { mock.restoreAll(); db.restore(); });

test("anonymous and view-only sessions cannot search, send a code or create admins", async () => {
  await request(app).post("/api/admins/new").send(body).expect(401);
  admin.permissions = ["admins.view"];
  await candidates().expect(403);
  await post("/verification", { email: body.email }).expect(403);
  await post("/new", body).expect(403);
  assert.equal(provisioning.requestVerification.mock.callCount(), 0);
  assert.equal(provisioning.provisionAccount.mock.callCount(), 0);
});

test("verification sends only the normalised email and binds the current admin session", async () => {
  const result = await post("/verification", { email: body.email }).expect(200);
  assert.equal(result.body.success, "1");
  const [email, actor, kind] = provisioning.requestVerification.mock.calls[0].arguments;
  assert.equal(email, "new.admin@example.test");
  assert.equal(actor.authId, 83);
  assert.equal(kind, "admin");
  await post("/verification", { email: "missing" }).expect(400);
});

test("rejects malformed inputs, unknown fields and out-of-scope grants before provisioning", async () => {
  for (const fields of [
    { firstname: "<script>" }, { lastname: "x".repeat(51) }, { lastname: "" }, { password: "x".repeat(11) },
    { password: "x".repeat(129) }, { verification_code: "12345" }, { verification_code: "1234567" },
    { challenge_id: "a".repeat(63) }, { emailverification: "1" }, { roll_id: 0 }, { roll_id: 2 },
  ]) await post("/new", { ...body, ...fields }).expect(400);
  await post("/new", { ...body, roll_id: 1 }).expect(403);
  assert.equal(provisioning.provisionAccount.mock.callCount(), 0);
});

test("admin creation checks the role again in the transaction and returns just the account number", async () => {
  const result = await post("/new", body).expect(201);
  assert.deepEqual(result.body.data, { id: 771 });
  const [input, actor, options] = provisioning.provisionAccount.mock.calls[0].arguments;
  assert.equal(input.email, "new.admin@example.test");
  assert.equal(actor.authId, 83);
  assert.equal(options.kind, "admin");
  assert.equal((await options.authoriseRole(1, actor, { LOCK: { UPDATE: "UPDATE" } })).code, 403);
  admin.permissions = PERMISSIONS;
  await post("/new", { ...body, roll_id: 1, password: "Kq7!Zm2#Xw9$Rt4%".repeat(8), lastname: "x".repeat(50) }).expect(201);
});

test("a new admin's password follows the 16-character rule and is refused in plain words before anything is created (owner, 22 Dec 2026)", async () => {
  const mix = "Password must have at least one uppercase letter, one lowercase letter, one digit and one special character.";
  const personal = "Password cannot contain the account's name or email address.";
  const refused = [
    ["Example-Only-12", "Password must have at least 16 characters."],
    ["x".repeat(16), mix],
    ["example-only-123", mix],
    ["Example-Only-One", mix],
    ["Example-Only-1234", "Password cannot contain four characters in a row in order, such as 1234 or abcd."],
    ["Example-Onnnly-12", "Password cannot use the same character three or more times in a row."],
    ["Example Only-1234", "Spaces and other invisible characters are not allowed in the password."],
    ["Welcome-Only-123x", "Password cannot contain an easy word such as “password”, “admin” or “qwerty”."],
    /* The new person's own words: first name Anne-Marie, surname O'Neill, email new.admin@example.test. */
    ["Anne-Wombat7!Hq#x", personal],
    ["Brisk7!Neill-Hq#x", personal],
    [`${"Kq7!Zm2#Xw9$Rt4%".repeat(8)}A`, "Password can be up to 128 characters."],
  ];
  for (const [password, message] of refused) {
    const res = await post("/new", { ...body, password }).expect(400);
    assert.equal(res.body.message, message, password);
    assert.equal(res.body.data.field, "password", password);
  }
  const missing = await post("/new", { ...body, password: undefined }).expect(400);
  assert.equal(missing.body.message, "Please enter a password.");
  assert.equal(provisioning.provisionAccount.mock.callCount(), 0);
});

test("picker filters unverified accounts and uses the session identity access window", async () => {
  const masked = await candidates().expect(200);
  assert.deepEqual(masked.body.data.rows, [{ id: 14, label: "Ann", detail: "a**@e******.test" }]);
  gate.isRevealed.mock.mockImplementation(id => id === 83);
  const revealed = await candidates().expect(200);
  assert.equal(revealed.body.data.rows[0].detail, "ann@example.test");
});

test("manual grant cannot bypass verification or overwrite a concurrent role change", async () => {
  const result = await access.grantAdmin({ user_id: 13, roll_id: 4 }, admin);
  assert.equal(result.code, 409);
  const update = mock.method(models.User, "update", async () => [0]);
  assert.equal((await access.grantAdmin({ user_id: 14, roll_id: 4 }, admin)).code, 409);
  assert.equal(update.mock.calls[0].arguments[1].where.roll_id, 2);
});
