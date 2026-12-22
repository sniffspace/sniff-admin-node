// Security check (Burp-style review, 22 Dec 2026): a new password must end every OTHER open session of
// that admin - a session someone else holds (a stolen token) must not outlive the password change.
// The session that made the change stays open. Every store is stubbed: no database, no Laravel, nothing sent.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const { identity } = require("../src/services/identity.service");
const { queries } = require("../src/modules/profile/profile.queries");
const helper = require("../src/modules/profile/profile.helper");
const fakeDb = require("./_fake-db");
const { unlock, access } = require("./_identity-access");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 7, name: "Viewer", access_level: "admin", access_type: "selected" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });
const ROW = Object.freeze({
  id: 1, firstname: "Rohit", lastname: "A****", username: "rohit_admin", email: "ro***@e******.com", phone: "0298765432", mobile: "04******78",
  fax: "", address: "1 Main St", suburb: "Sydney", state: "NSW", country: 13, postcode: "2000", is_deleted: "0",
});
const REAL = Object.freeze({ lastname: "Arora", email: "rohit@example.com", mobile: "0412345678", gender: "", unreadable: false });
const COLUMNS = [
  { name: "firstname", type: "varchar", max: 100 }, { name: "lastname", type: "varchar", max: 100 }, { name: "username", type: "varchar", max: 50 },
  { name: "phone", type: "varchar", max: 11 }, { name: "fax", type: "varchar", max: 20 }, { name: "address", type: "varchar", max: 60 },
  { name: "suburb", type: "varchar", max: 45 }, { name: "state", type: "varchar", max: 100 }, { name: "postcode", type: "varchar", max: 10 },
  { name: "country", type: "int", max: null },
];
const FORM = Object.freeze({ firstname: "Rohit", username: "rohit_admin", phone: "0298765432", fax: "", address: "1 Main St", suburb: "Sydney", state: "NSW", country_id: 13, postcode: "2000" });
const PASSWORD = "Brisk7!Wombat-Hq";

let db;
let writeResult;
const saved = {};
beforeEach(() => {
  authHelper.resetLockouts();
  access._reset();
  helper._resetLimits();
  writeResult = null;
  for (const k of ["one", "countries", "countryExists", "columns", "update"]) saved[k] = queries[k];
  Object.assign(saved, { lookup: identity.lookup, write: identity.write, restore: identity.restore, mobileOwners: identity.mobileOwners, fits: identity.fits, check: laravel.checkEmailPassword });
  queries.one = async (id) => (id === 1 ? { ...ROW } : null);
  queries.countries = async () => [{ id: 13, country_name: "Australia" }];
  queries.countryExists = async (id) => Number(id) === 13;
  queries.columns = async () => COLUMNS;
  queries.update = async () => 1;
  identity.lookup = async (ids) => ({ ok: true, byId: new Map(ids.map((i) => [Number(i), { ...REAL }])) });
  identity.mobileOwners = async () => ({ ok: true, ids: [] });
  identity.write = async (id, values) => writeResult || { ok: true, rows: 1, previous: { id }, columns: Object.keys(values) };
  identity.restore = async () => true;
  identity.fits = () => true;
  db = fakeDb.install({ Roll: ROLES, ModuleAction: [], RollAction: [], User: [person(1, 1), person(3, 7)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  access._reset();
  for (const k of ["one", "countries", "countryExists", "columns", "update"]) queries[k] = saved[k];
  Object.assign(identity, { lookup: saved.lookup, write: saved.write, restore: saved.restore, mobileOwners: saved.mobileOwners, fits: saved.fits });
  laravel.checkEmailPassword = saved.check;
});

const signIn = async (id) => (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
const me = (token) => request(app).get("/api/auth/me").set("Authorization", `Bearer ${token}`);
const save = (token, body) => request(app).put("/api/profile").set("Authorization", `Bearer ${token}`).send(body);

test("a new password ends the admin's OTHER sessions; this one and other admins' sessions stay open", async () => {
  const mine = await signIn(1);
  const stolen = await signIn(1);
  const someoneElse = await signIn(3);
  unlock(mine);
  const res = await save(mine, { ...FORM, password: PASSWORD, confirm_password: PASSWORD });
  assert.equal(res.status, 200, res.body.message);
  assert.equal((await me(stolen)).status, 401, "the other session of this admin has ended");
  assert.equal((await me(mine)).status, 200, "the session that changed the password stays open");
  assert.equal((await me(someoneElse)).status, 200, "another admin is not touched");
});

test("saving without a new password leaves the other sessions open", async () => {
  const mine = await signIn(1);
  const other = await signIn(1);
  const res = await save(mine, { ...FORM, address: "2 Main St" });
  assert.equal(res.status, 200, res.body.message);
  assert.equal((await me(other)).status, 200);
});

test("a password change that the sign-in service refuses leaves the other sessions open", async () => {
  const mine = await signIn(1);
  const other = await signIn(1);
  unlock(mine);
  writeResult = { ok: false, reason: "unavailable" };
  const res = await save(mine, { ...FORM, password: PASSWORD, confirm_password: PASSWORD });
  assert.equal(res.status, 503);
  assert.equal((await me(other)).status, 200, "nothing changed, so nothing ends");
});
