// A customer's bank accounts are VIEW ONLY in the new admin, as in myAdmin (owner, 26 Nov 2026:
// "admin bank = view only with the code - remove add / edit / delete"). Real details are read
// through the encryption service after the access code (identity-masking-qc, identity-qc); here:
// no address is left that adds, changes, deletes or re-orders an account.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const fakeDb = require("./_fake-db");

const ROLES = [{ id: 1, name: "Administrator", access_level: "all", access_type: "all" }];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const GOOD = { account_holder_name: "Sarah O'Brien", bank_name: "CBA", bsb_code: "062000", account_number: "12345678", confirm_account_number: "12345678" };

let db;
const saved = {};
beforeEach(() => {
  authHelper.resetLockouts();
  saved.check = laravel.checkEmailPassword;
  db = fakeDb.install({ Roll: ROLES, ModuleAction: [], RollAction: [], User: [person(1, 1)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  laravel.checkEmailPassword = saved.check;
});

const as = async (id) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  return (method, url, body) => request(app)[method](url).set("Authorization", `Bearer ${token}`).send(body);
};

test("bank changes require an access code even for an administrator; delete and primary changes are unavailable", async () => {
  const call = await as(1);
  for (const [method, url, body] of [
    ["post", "/api/customers/501/bank", GOOD],
    ["put", "/api/customers/501/bank/31", GOOD],
    ["delete", "/api/customers/501/bank/31", undefined],
    ["post", "/api/customers/501/bank/31/primary", undefined],
  ]) {
    const res = await call(method, url, body);
    assert.equal(res.status, method === "put" || url.endsWith("/bank") ? 403 : 404, `${method.toUpperCase()} ${url}`);
  }
});

test("signed out, the bank addresses still answer 401 first", async () => {
  assert.equal((await request(app).get("/api/customers/501/bank")).status, 401);
});
