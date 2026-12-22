// Customer edit QC: the app's rules and wording, the two stores kept in step
// (Laravel first, put back if the main save fails), verification never
// touched, and every refusal before anything is written. SQL and the Laravel
// store are stubbed.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const { queries } = require("../src/modules/customers/customers.queries");
const { identity, encryptedLength } = require("../src/services/identity.service");
const { normaliseMobile, mobileVariants, maskName, maskPhone } = require("../src/modules/customers/customers.edit");
const fakeDb = require("./_fake-db");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 7, name: "Operator", access_level: "admin", access_type: "selected" },
];
const ACTIONS = [
  { id: 120, module_key: "mod_user", action: "customer_list" },
  { id: 256, module_key: "mod_user", action: "customer_view" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });

const ROW = {
  id: 501,
  firstname: "Sarah",
  lastname: "O******",
  mobile: "04******78",
  state: "WA",
  account_type: "both",
  user_type: "2",
  abn: "",
  business_name: "",
  is_deleted: "0",
  access_level: "front",
  mobileverification: "0",
  idverification: "0",
  isgreenidverified: "0",
};
const REAL = { email: "sarah@example.com", lastname: "O'Brien", mobile: "0412345678", gender: "", unreadable: false };
const FORM = { firstname: "Sarah", lastname: "O'Brien", mobile: "0412 345 678", state: "WA", account_type: "both", user_type: "2", abn: "", business_name: "" };

let db;
let calls;
let row;
let real;
let lookupOk;
let owners;
let writeResult;
let upcoming;
let failMain;
const saved = {};

beforeEach(() => {
  authHelper.resetLockouts();
  calls = [];
  row = { ...ROW };
  real = { ...REAL };
  lookupOk = true;
  owners = { ok: true, ids: [] };
  writeResult = null;
  upcoming = [];
  failMain = false;
  for (const k of ["one", "activeBookings", "updateProfile"]) saved[k] = queries[k];
  Object.assign(saved, { lookup: identity.lookup, mobileOwners: identity.mobileOwners, write: identity.write, restore: identity.restore, fits: identity.fits, check: laravel.checkEmailPassword });
  queries.one = async (id) => (id === 501 ? { ...row } : id === 1 ? { ...row, id: 1, access_level: "all" } : null);
  queries.activeBookings = async () => upcoming;
  queries.updateProfile = async (id, fields) => {
    calls.push({ name: "main", id, fields });
    if (failMain) throw new Error("deadlock");
    return 1;
  };
  identity.lookup = async (ids) => (lookupOk ? { ok: true, byId: new Map(real ? ids.map((i) => [Number(i), { ...real }]) : []) } : { ok: false, reason: "unreachable" });
  identity.mobileOwners = async (variants, exceptId) => {
    calls.push({ name: "owners", variants, exceptId });
    return owners;
  };
  identity.write = async (id, values) => {
    calls.push({ name: "laravel", id, values });
    return writeResult || { ok: true, rows: 1, previous: [{ id: 9, lastname: "OLD" }], columns: Object.keys(values) };
  };
  identity.restore = async (written) => {
    calls.push({ name: "restore", written });
    return true;
  };
  identity.fits = (column, value) => !(column === "firstname" && value.length > 47);
  db = fakeDb.install({ Roll: ROLES, ModuleAction: ACTIONS, RollAction: [{ roll_id: 7, action_id: 120 }, { roll_id: 7, action_id: 256 }], User: [person(1, 1), person(3, 7)] });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  for (const k of ["one", "activeBookings", "updateProfile"]) queries[k] = saved[k];
  Object.assign(identity, { lookup: saved.lookup, mobileOwners: saved.mobileOwners, write: saved.write, restore: saved.restore, fits: saved.fits });
  laravel.checkEmailPassword = saved.check;
});

const as = async (id) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  return { put: (url, body) => request(app).put(url).set("Authorization", `Bearer ${token}`).send(body) };
};
const put = async (body, id = 501) => (await as(1)).put(`/api/customers/${id}`, body);
const names = () => calls.map((c) => c.name);

/* ===================== saves ===================== */

test("surname + mobile: Laravel gets the real values first, the main row the app's masks; logged masked; verification untouched", async () => {
  const res = await put({ ...FORM, lastname: "Nguyen", mobile: "0498 765 432" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.message, "Saved - Surname, Mobile.");
  assert.deepEqual(names(), ["owners", "laravel", "main"], "duplicate check, then Laravel, then the main row");
  assert.deepEqual(calls.find((c) => c.name === "laravel").values, { lastname: "Nguyen", mobile: "0498765432" });
  const main = calls.find((c) => c.name === "main").fields;
  assert.equal(main.lastname, "N*****");
  assert.equal(main.mobile, "04******32");
  assert.equal(main.countrycode, "AU");
  assert.equal(main.updated_by, 1);
  assert.match(main.updated_date, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.match(main.admin_update_by_date, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, "myAdmin's own format");
  for (const flag of ["mobileverification", "emailverification", "idverification", "isgreenidverified", "active"]) assert.equal(flag in main, false, `${flag} never written`);
  const logRow = db.tables.ActivityLog.at(-1);
  assert.equal(logRow.log_type, "Customer edited");
  assert.deepEqual(JSON.parse(logRow.save_old_data), { lastname: "O******", mobile: "04******78" });
  assert.deepEqual(JSON.parse(logRow.save_new_data), { lastname: "N*****", mobile: "04******32" });
  assert.doesNotMatch(logRow.save_new_data + logRow.save_old_data, /Nguyen|0498765432|O'Brien/, "no clear PII in dtm_log");
});

test("first name: written to both stores (Laravel keeps a copy); the same number typed differently is not a change", async () => {
  const res = await put({ ...FORM, firstname: "Sara", mobile: "+61 412 345 678" });
  assert.equal(res.status, 200);
  assert.deepEqual(calls.find((c) => c.name === "laravel").values, { firstname: "Sara" });
  assert.equal(calls.find((c) => c.name === "main").fields.firstname, "Sara");
  assert.equal(names().includes("owners"), false, "unchanged mobile is not re-checked");
});

test("local-only fields: state, business with ABN and name; switching back to personal clears both (as myAdmin)", async () => {
  let res = await put({ ...FORM, state: "nsw", user_type: "1", abn: "12345678901", business_name: "Paws & Co" });
  assert.equal(res.status, 200);
  assert.deepEqual(names(), ["main"], "nothing to write in Laravel");
  const f = calls[0].fields;
  assert.equal(f.state, "NSW");
  assert.equal(f.user_type, "1");
  assert.equal(f.abn, "12345678901");
  assert.equal(f.business_name, "Paws & Co");
  row = { ...row, user_type: "1", abn: "12345678901", business_name: "Paws & Co" };
  calls = [];
  res = await put({ ...FORM, user_type: "2", abn: "99999999999", business_name: "ignored" });
  assert.equal(res.status, 200);
  assert.deepEqual(calls[0].fields.abn, "");
  assert.deepEqual(calls[0].fields.business_name, "");
});

test("nothing changed -> 400 and nothing written", async () => {
  const res = await put(FORM);
  assert.equal(res.status, 400);
  assert.equal(res.body.message, "Nothing has changed.");
  assert.equal(calls.length, 0);
});

/* ===================== refusals ===================== */

test("the app's field rules and wording; refused before anything is written", async () => {
  const cases = [
    [{ firstname: "" }, "Please enter the first name."],
    [{ firstname: "A".repeat(51) }, "First name must be 1 to 50 characters."],
    [{ firstname: "Sarah2" }, "First name can only contain letters, spaces and ' - . characters"],
    [{ firstname: "Admin Sniffspace" }, "“Admin, Sniffspace” is not allowed in a name. Please use a real name."],
    [{ lastname: "Smith<b>" }, "Surname can only contain letters, spaces and ' - . characters"],
    [{ mobile: "abc" }, "Please enter a valid phone number."],
    [{ state: "XX" }, "Please select a state."],
    [{ account_type: "guest" }, "Please select a valid account type."],
    [{ user_type: "3" }, "Please select a valid user type."],
    [{ user_type: "1", abn: "", business_name: "Paws" }, "Please enter the 11-digit ABN number."],
    [{ user_type: "1", abn: "1234567890", business_name: "Paws" }, "ABN must be exactly 11 digits."],
    [{ user_type: "1", abn: "12345678901", business_name: "" }, "Please enter the business name."],
    [{ user_type: "1", abn: "12345678901", business_name: "Sniffspace Admin" }, "“Sniffspace, Admin” is not allowed here."],
    [{ user_type: "1", abn: "12345678901", business_name: "<script>" }, "Business name cannot contain the < or > characters."],
    [{ email: "new@x.com" }, "“email” cannot be changed here."],
    [{ idverification: "1" }, "“idverification” cannot be changed here."],
  ];
  for (const [patch, message] of cases) {
    const res = await put({ ...FORM, ...patch });
    assert.equal(res.status, 400, JSON.stringify(patch));
    assert.equal(res.body.message, message, JSON.stringify(patch));
  }
  const ok50 = await put({ ...FORM, lastname: "B".repeat(50) });
  assert.equal(ok50.status, 200, "50 characters is allowed");
  assert.equal(calls.filter((c) => c.name === "main").length, 1, "only the valid one was written");
});

test("short names (Ng, Li) are real names and allowed; 'Bank' and 'Dog' are on the app's exception list", async () => {
  assert.equal((await put({ ...FORM, lastname: "Ng" })).status, 200);
  assert.equal((await put({ ...FORM, firstname: "Li", lastname: "Bank" })).status, 200);
});

test("mobile: AU rule (04 / 02 / 03 / 07 / 08, with or without 61), a blank number cannot replace a real one", async () => {
  assert.equal(normaliseMobile("0412 345 678"), "0412345678");
  assert.equal(normaliseMobile("+61 412 345 678"), "412345678");
  assert.equal(normaliseMobile("02 9876 5432"), "0298765432");
  assert.equal(normaliseMobile("0512345678"), null, "05 is not an AU mobile or landline");
  assert.equal(normaliseMobile("041234567"), null, "too short");
  assert.equal(normaliseMobile(""), "");
  let res = await put({ ...FORM, mobile: "0512 345 678" });
  assert.equal(res.status, 400);
  assert.equal(res.body.message, "Please enter a valid Australian phone number.");
  assert.equal(res.body.data.field, "mobile");
  res = await put({ ...FORM, mobile: "" });
  assert.equal(res.body.message, "Please enter the phone number.");
  real.mobile = "";
  res = await put({ ...FORM, mobile: "" });
  assert.equal(res.body.message, "Nothing has changed.", "no number before, none now");
  assert.equal(calls.length, 0);
});

test("mobile already linked to another account: the app's message; every stored spelling is checked", async () => {
  owners = { ok: true, ids: [777] };
  const res = await put({ ...FORM, mobile: "0498 765 432" });
  assert.equal(res.status, 400);
  assert.equal(res.body.message, "Mobile number already linked to another account. Please use a different number.");
  const asked = calls.find((c) => c.name === "owners");
  assert.equal(asked.exceptId, 501);
  for (const v of ["0498765432", "498765432", "0498 765 432", "+61498765432"]) assert.ok(asked.variants.includes(v), v);
  assert.equal(names().includes("laravel"), false);
  owners = { ok: false, reason: "unreachable" };
  const down = await put({ ...FORM, mobile: "0498 765 432" });
  assert.equal(down.status, 503, "cannot check -> cannot save");
});

test("removing a role with an upcoming booking in it is refused (the app's rule), the other role is fine", async () => {
  upcoming = [{ booking_id: 1, user_id: 77, space_owner_id: 501 }];
  let res = await put({ ...FORM, account_type: "dog" });
  assert.equal(res.status, 400);
  assert.match(res.body.message, /upcoming booking as a host/);
  assert.equal(res.body.data.field, "account_type");
  res = await put({ ...FORM, account_type: "space" });
  assert.equal(res.status, 200, "guest role removed - no booking as a guest");
  upcoming = [{ booking_id: 2, user_id: 501, space_owner_id: 88 }];
  res = await put({ ...FORM, account_type: "space" });
  assert.match(res.body.message, /upcoming booking as a guest/);
});

test("a name too long for Laravel's encrypted column is refused, not cut", async () => {
  const res = await put({ ...FORM, firstname: "A".repeat(48) });
  assert.equal(res.status, 400);
  assert.equal(res.body.message, "First name is too long to store in the sign-in service. Please shorten it.");
  assert.equal(calls.length, 0);
});

test("sign-in service: unreadable -> name/mobile cannot change; no record -> clear message; write failure -> nothing changed", async () => {
  lookupOk = false;
  let res = await put({ ...FORM, lastname: "Nguyen" });
  assert.equal(res.status, 503);
  const { lastname: _l, mobile: _m, ...localOnly } = FORM;
  res = await put({ ...localOnly, state: "VIC" });
  assert.equal(res.status, 200, "fields that live only in the main row still save (the screen leaves surname and mobile out)");
  res = await put({ ...localOnly, firstname: "Sara" });
  assert.equal(res.status, 503, "first name has a Laravel copy, so it waits for the store too");
  lookupOk = true;
  real = null;
  calls = [];
  res = await put({ ...FORM, lastname: "Nguyen", mobile: "" });
  assert.equal(res.status, 409);
  assert.match(res.body.message, /no record in the sign-in service/);
  res = await put({ ...FORM, firstname: "Sara", lastname: "", mobile: "" });
  assert.equal(res.status, 200, "no Laravel row: first name saves in the main row only");
  assert.deepEqual(names(), ["main"]);
  real = { ...REAL };
  calls = [];
  writeResult = { ok: false, reason: "unreachable" };
  res = await put({ ...FORM, lastname: "Nguyen" });
  assert.equal(res.status, 503);
  assert.equal(names().includes("main"), false, "Laravel failed -> the main row is not touched");
});

test("no access code yet, or its window ended: first name, surname and mobile wait for the code - 403, nothing written; the other details still save", async () => {
  const { lastname: _l, mobile: _m, ...localOnly } = FORM;
  for (const reason of ["locked", "access_ended"]) {
    identity.lookup = async () => ({ ok: false, reason });
    calls = [];
    let res = await put({ ...localOnly, firstname: "Sara" });
    assert.equal(res.status, 403, reason);
    assert.equal(res.body.type, "identity_locked");
    assert.match(res.body.message, /access code/);
    assert.deepEqual(calls, [], "nothing written anywhere");
    res = await put({ ...FORM, lastname: "Nguyen" });
    assert.equal(res.status, 403, reason);
    assert.deepEqual(calls, []);
    res = await put({ ...localOnly, state: "VIC" });
    assert.equal(res.status, 200, "what only the main row holds saves without the code");
  }
});

/* Found 22 Dec 2026: an account that never finished signing up has no first name. The form holds that
   field locked until the access code, so "Please enter the first name." stopped every save of the other
   details. An unchanged empty name now passes; a stored name still cannot be emptied. */
test("an account stored with no first name: its other details save and the name stays empty; a stored name cannot be emptied", async () => {
  const { lastname: _l, mobile: _m, ...localOnly } = FORM;
  identity.lookup = async () => ({ ok: false, reason: "locked" });
  row.firstname = "";
  let res = await put({ ...localOnly, firstname: "", state: "VIC" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const main = calls.find((c) => c.name === "main");
  assert.equal(main.fields.state, "VIC");
  assert.ok(!("firstname" in main.fields), "the empty first name is not written again");
  assert.ok(!names().includes("laravel"), "the sign-in service is not touched");

  row.firstname = "Sarah";
  calls = [];
  res = await put({ ...localOnly, firstname: "", state: "VIC" });
  assert.equal(res.status, 400);
  assert.equal(res.body.message, "Please enter the first name.");
  assert.equal(res.body.data.field, "firstname");
  assert.deepEqual(calls, [], "refused before anything is written");

  row.firstname = null;
  calls = [];
  res = await put({ ...localOnly, firstname: "   ", state: "VIC" });
  assert.equal(res.status, 200, "a stored NULL name and typed spaces are the same empty name");
});

test("the main save fails after Laravel was written: Laravel is put back, the answer says nothing changed", async () => {
  failMain = true;
  const res = await put({ ...FORM, lastname: "Nguyen" });
  assert.equal(res.status, 500);
  assert.equal(res.body.message, "The changes could not be saved. Nothing was changed. Try again.");
  assert.deepEqual(names(), ["laravel", "main", "restore"]);
  assert.equal(db.tables.ActivityLog.filter((r) => r.log_type === "Customer edited").length, 0);
});

test("who may edit: a session, customers.edit, a customer (not an admin), not a deleted account", async () => {
  assert.equal((await request(app).put("/api/customers/501").send(FORM)).status, 401);
  assert.equal((await (await as(3)).put("/api/customers/501", FORM)).status, 403);
  assert.equal((await put(FORM, 1)).status, 404, "an admin account is not edited here");
  assert.equal((await put(FORM, 999)).status, 404);
  assert.equal((await put(FORM, "abc")).status, 400);
  row.is_deleted = "1";
  const res = await put({ ...FORM, state: "VIC" });
  assert.equal(res.status, 409);
  assert.equal(calls.length, 0);
});

test("one number, many spellings: never seen as a change", () => {
  const { sameNumber } = require("../src/modules/customers/customers.edit");
  assert.equal(sameNumber("412345678", "0412345678"), true);
  assert.equal(sameNumber("+61 412 345 678", "0412 345 678"), true);
  assert.equal(sameNumber("0412345679", "0412345678"), false);
  assert.equal(sameNumber("", ""), true);
});

test("masks and spellings match the app", () => {
  assert.equal(maskName("O'Brien"), "O******");
  assert.equal(maskPhone("0412345678"), "04******78");
  assert.equal(maskPhone("123"), "***");
  assert.deepEqual(mobileVariants("0412 345 678", "0412345678").sort(), ["+61412345678", "0412 345 678", "0412 345 678", "0412345678", "0412345678", "412345678", "61412345678"].sort());
});

test("identity.fits: a 47-byte first name fits Laravel's varchar(100), 48 does not (encrypted length)", () => {
  assert.equal(encryptedLength("A".repeat(47)), 88);
  assert.equal(encryptedLength("A".repeat(48)), 120);
});
