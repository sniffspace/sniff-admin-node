// The admin's own profile (/api/profile) - old myAdmin's "update profile" (mod_user update_profile)
// with the owner's 26 Nov 2026 design: name, username, phone, fax, address, suburb, state, country
// and postcode are saved to dtm_user as the old page saved them; surname, mobile and a new password
// go to the sign-in service (Laravel updateUserProfile), and only once this session has entered its
// access code; the email is shown but never changed here. Every store is stubbed: no database, no
// Laravel, nothing sent.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const { sequelize } = require("../src/bootstrap/database");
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

/* The admin's own dtm_user row: live keeps MASKED copies of the surname, email and mobile here. */
const ROW = Object.freeze({
  id: 1, firstname: "Rohit", lastname: "A****", username: "rohit_admin", email: "ro***@e******.com", phone: "0298765432", mobile: "04******78",
  fax: "", address: "1 Main St", suburb: "Sydney", state: "NSW", country: 13, postcode: "2000", is_deleted: "0",
});
/* What the sign-in service holds for that admin. */
const REAL = Object.freeze({ lastname: "Arora", email: "rohit@example.com", mobile: "0412345678", gender: "", unreadable: false });
/* information_schema.COLUMNS for dtm_user, as a test database might answer. */
const COLUMNS = [
  { name: "firstname", type: "varchar", max: 100 },
  { name: "lastname", type: "varchar", max: 100 },
  { name: "username", type: "varchar", max: 50 },
  { name: "phone", type: "varchar", max: 11 },
  { name: "fax", type: "varchar", max: 20 },
  { name: "address", type: "varchar", max: 60 },
  { name: "suburb", type: "varchar", max: 45 },
  { name: "state", type: "varchar", max: 100 },
  { name: "postcode", type: "varchar", max: 10 },
  { name: "country", type: "int", max: null },
];
const FORM = Object.freeze({ firstname: "Rohit", username: "rohit_admin", phone: "0298765432", fax: "", address: "1 Main St", suburb: "Sydney", state: "NSW", country_id: 13, postcode: "2000" });
const PASSWORD = "Brisk7!Wombat-Hq";
/* 16 characters of every kind with no repeat and no run; eight of them make the longest password allowed. */
const BLOCK = "Kq7!Zm2#Xw9$Rt4%";

let db;
let calls;
let row;
let lookupAnswer;
let owners;
let writeResult;
let failMain;
const saved = {};
beforeEach(() => {
  authHelper.resetLockouts();
  access._reset();
  helper._resetLimits();
  calls = [];
  row = { ...ROW };
  lookupAnswer = null;
  owners = { ok: true, ids: [] };
  writeResult = null;
  failMain = false;
  for (const k of ["one", "countries", "countryExists", "columns", "update"]) saved[k] = queries[k];
  Object.assign(saved, { lookup: identity.lookup, write: identity.write, restore: identity.restore, mobileOwners: identity.mobileOwners, fits: identity.fits, check: laravel.checkEmailPassword });
  queries.one = async (id) => {
    calls.push({ name: "one", id });
    return id === 1 ? { ...row } : id === 3 ? { ...row, id: 3, firstname: "F3" } : null;
  };
  queries.countries = async () => [{ id: 13, country_name: "Australia" }, { id: 99, country_name: "New Zealand" }];
  queries.countryExists = async (id) => [13, 99].includes(Number(id));
  queries.columns = async () => COLUMNS;
  queries.update = async (id, fields) => {
    calls.push({ name: "main", id, fields });
    if (failMain) throw new Error("deadlock");
    return 1;
  };
  identity.lookup = async (ids, options) => {
    calls.push({ name: "lookup", ids, options });
    return lookupAnswer || { ok: true, byId: new Map(ids.map((i) => [Number(i), { ...REAL }])) };
  };
  identity.mobileOwners = async (variants, exceptId) => {
    calls.push({ name: "owners", variants, exceptId });
    return owners;
  };
  identity.write = async (id, values, options = {}) => {
    calls.push({ name: "laravel", id, values, password: options.password || "" });
    return writeResult || { ok: true, rows: 1, previous: { id, firstname: "Rohit", lastname: "Arora", mobile: "0412345678", gender: "" }, columns: Object.keys(values) };
  };
  identity.restore = async (written) => {
    calls.push({ name: "restore", written });
    return true;
  };
  identity.fits = (column, value) => !(column === "firstname" && value.length > 47);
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

const as = async (id, { code = false } = {}) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  if (code) unlock(token);
  const auth = (r) => r.set("Authorization", `Bearer ${token}`);
  return { get: (url) => auth(request(app).get(url)), put: (url, body) => auth(request(app).put(url)).send(body) };
};
const names = () => calls.filter((c) => c.name !== "one").map((c) => c.name);
const writes = () => calls.filter((c) => c.name === "main" || c.name === "laravel");

/* ===================== reading ===================== */

test("signed out 401; any signed-in admin opens their OWN profile - no permission needed, no id to choose", async () => {
  assert.equal((await request(app).get("/api/profile")).status, 401);
  assert.equal((await request(app).put("/api/profile").send(FORM)).status, 401);
  const viewer = await as(3); // a role with no rights at all
  const res = await viewer.get("/api/profile");
  assert.equal(res.status, 200);
  assert.equal(res.body.data.profile.id, 3);
  assert.deepEqual(calls.filter((c) => c.name === "one").map((c) => c.id), [3], "only the signed-in admin's own row is read");
});

test("before the code: the masked copies the row holds, the sign-in service not asked; the countries and every limit", async () => {
  const res = await (await as(1)).get("/api/profile");
  assert.equal(res.status, 200);
  const d = res.body.data;
  assert.equal(res.body.type, "admin_profile");
  assert.deepEqual(d.profile, {
    id: 1, firstname: "Rohit", lastname: "A****", email: "ro***@e******.com", username: "rohit_admin", phone: "0298765432", mobile: "04******78",
    fax: "", address: "1 Main St", suburb: "Sydney", state: "NSW", country_id: 13, postcode: "2000", identity: "masked",
  });
  assert.equal(d.identity_revealed, false);
  assert.equal(d.notice, null);
  assert.deepEqual(d.countries, [{ id: 13, name: "Australia" }, { id: 99, name: "New Zealand" }]);
  /* the old page's own limits, capped by the real column where that is smaller */
  assert.deepEqual(d.limits, { firstname: 50, lastname: 50, username: 30, phone: 10, fax: 10, address: 60, suburb: 45, state: 50, postcode: 4, password: 128 });
  assert.deepEqual(names(), [], "nothing is read from the sign-in service before the code");
});

test("after the code: the real surname, email and mobile, from one exact read of the admin's own id", async () => {
  const res = await (await as(1, { code: true })).get("/api/profile");
  const p = res.body.data.profile;
  assert.deepEqual([p.lastname, p.email, p.mobile, p.identity], ["Arora", "rohit@example.com", "0412345678", "ok"]);
  assert.equal(res.body.data.identity_revealed, true);
  assert.deepEqual(calls.find((c) => c.name === "lookup"), { name: "lookup", ids: [1], options: { exact: true } });

  lookupAnswer = { ok: false, reason: "unavailable" };
  const down = await (await as(1, { code: true })).get("/api/profile");
  assert.equal(down.status, 200, "the page still opens");
  assert.equal(down.body.data.profile.identity, "unavailable");
  assert.equal(down.body.data.profile.lastname, null);
  assert.equal(down.body.data.profile.email, "ro***@e******.com", "the email falls back to the masked copy");
  assert.match(down.body.data.notice, /could not be loaded/);
});

/* ===================== saving what dtm_user holds ===================== */

test("name, username, phone, fax, address, suburb, state, country and postcode save to dtm_user as old myAdmin did - no code needed, the sign-in service untouched, one log row", async () => {
  const res = await (await as(1)).put("/api/profile", {
    firstname: "Rohan", username: "rohan_admin", phone: "02 1111 2222", fax: "0233334444", address: "2 High St", suburb: "Parramatta", state: "NSW", country_id: 99, postcode: "2150",
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.message, "Saved - Name, Username, Phone, Fax, Address, Suburb, Country, Postcode.");
  assert.deepEqual(names(), ["main"]);
  assert.deepEqual(calls.find((c) => c.name === "main"), {
    name: "main",
    id: 1,
    fields: { firstname: "Rohan", username: "rohan_admin", phone: "0211112222", fax: "0233334444", address: "2 High St", suburb: "Parramatta", country: 99, postcode: "2150" },
  });
  const logRow = db.tables.ActivityLog.at(-1);
  assert.equal(logRow.log_type, "Profile updated");
  assert.match(logRow.description, /Name, Username, Phone, Fax, Address, Suburb, Country, Postcode/);
  assert.deepEqual(JSON.parse(logRow.save_old_data).firstname, "Rohit");
  assert.deepEqual(JSON.parse(logRow.save_new_data).firstname, "Rohan");
});

test("nothing changed -> 400 and nothing written", async () => {
  const res = await (await as(1)).put("/api/profile", { ...FORM });
  assert.equal(res.status, 400);
  assert.equal(res.body.message, "Nothing has changed.");
  assert.deepEqual(writes(), []);
});

test("old myAdmin's checks, same rules, at their boundaries - refused before anything is written", async () => {
  const admin = await as(1);
  const refused = [
    [{ firstname: "" }, "firstname", "Please enter your name."],
    [{ firstname: "a".repeat(51) }, "firstname", "Name must be 1 to 50 characters."],
    [{ firstname: "Ro<b>" }, "firstname", "Name can only contain letters, spaces and ' - . characters"],
    [{ username: "" }, "username", "Please enter your username."],
    [{ username: "abcde" }, "username", "Username must have at least 6 characters."],
    [{ username: "a".repeat(31) }, "username", "Username can be up to 30 characters."],
    [{ username: "abc def" }, "username", "Whitespace is not allowed in the username."],
    [{ username: "_abcdef" }, "username", "Username should not start with an underscore (_)."],
    [{ username: "abc-def" }, "username", "Username can only contain letters, numbers and underscores (_)."],
    [{ phone: "029876543" }, "phone", "Phone must be 10 digits long."],
    [{ phone: "02987654321" }, "phone", "Phone must be 10 digits long."],
    [{ phone: "02a8765432" }, "phone", "Phone can contain digits only."],
    [{ fax: "123" }, "fax", "Fax must be 10 digits long."],
    [{ postcode: "200" }, "postcode", "Postcode must be 4 digits."],
    [{ postcode: "20000" }, "postcode", "Postcode must be 4 digits."],
    [{ postcode: "2a00" }, "postcode", "Postcode can contain digits only."],
    [{ state: "a".repeat(51) }, "state", "State can be up to 50 characters."],
    [{ address: "<b>1 Main</b>" }, "address", "Address cannot contain the < or > characters."],
    [{ address: "a".repeat(61) }, "address", "Address can be up to 60 characters."],
    [{ suburb: "a".repeat(46) }, "suburb", "Suburb can be up to 45 characters."],
    [{ country_id: 5 }, "country_id", "Please choose a country from the list."],
    [{ country_id: "x" }, "country_id", "Please choose a country from the list."],
    [{ email: "new@example.com" }, "email", "“email” cannot be changed here."],
    [{ id: 3 }, "id", "“id” cannot be changed here."],
  ];
  for (const [change, field, message] of refused) {
    const res = await admin.put("/api/profile", { ...FORM, ...change });
    assert.equal(res.status, 400, JSON.stringify(change));
    assert.equal(res.body.message, message, JSON.stringify(change));
    assert.equal(res.body.data && res.body.data.field, field, JSON.stringify(change));
  }
  assert.deepEqual(writes(), [], "nothing was written for any of them");

  const accepted = [{ firstname: "a".repeat(50) }, { username: "abcdef" }, { username: "a".repeat(30) }, { address: "a".repeat(60) }, { suburb: "a".repeat(45) }, { state: "a".repeat(50) }, { country_id: 0 }];
  for (const change of accepted) {
    calls = [];
    const res = await admin.put("/api/profile", { ...FORM, ...change });
    assert.equal(res.status, 200, `${JSON.stringify(change)}: ${res.body.message}`);
  }
});

/* ===================== surname, mobile and password: the sign-in service, after the code ===================== */

test("surname, mobile and a new password wait for the access code: 403, nothing written anywhere", async () => {
  const admin = await as(1);
  for (const change of [{ lastname: "Sharma" }, { mobile: "0498765432" }, { password: PASSWORD, confirm_password: PASSWORD }]) {
    const res = await admin.put("/api/profile", { ...FORM, firstname: "Rohan", ...change });
    assert.equal(res.status, 403, JSON.stringify(change));
    assert.equal(res.body.type, "identity_locked");
    assert.match(res.body.message, /access code/);
  }
  assert.deepEqual(calls.filter((c) => c.name !== "one"), [], "not even the name was saved: the whole form waits");
});

test("a new password: 16 to 128 characters, every kind of character, nothing easy and not the admin's own name - and confirmed (owner, 22 Dec 2026)", async () => {
  const admin = await as(1, { code: true });
  const mix = "Password must have at least one uppercase letter, one lowercase letter, one digit and one special character.";
  const personal = "Password cannot contain the account's name or email address.";
  const refused = [
    ["Brisk7!Wombat-H", "password", "Password must have at least 16 characters."],
    ["Abcde1!x", "password", "Password must have at least 16 characters."],
    [`${BLOCK.repeat(8)}A`, "password", "Password can be up to 128 characters."],
    ["Brisk7! Wombat-Hq", "password", "Spaces and other invisible characters are not allowed in the password."],
    ["brisk7!wombat-hq", "password", mix],
    ["BRISK7!WOMBAT-HQ", "password", mix],
    ["Brisk-!Wombat-Hq", "password", mix],
    ["Brisk7xWombat9Hq", "password", mix],
    ["Brisk7!Wooombat-H", "password", "Password cannot use the same character three or more times in a row."],
    ["Brisk7!Wombat-1234", "password", "Password cannot contain four characters in a row in order, such as 1234 or abcd."],
    ["My-Password-7!Wq", "password", "Password cannot contain an easy word such as “password”, “admin” or “qwerty”."],
    /* The admin's own words: the first name on the form, the surname and the email the sign-in service holds. */
    ["Rohit7!Wombat-Hq9", "password", personal],
    ["Arora7!Wombat-Hq9", "password", personal],
  ];
  for (const [password, field, message] of refused) {
    const res = await admin.put("/api/profile", { ...FORM, password, confirm_password: password });
    assert.equal(res.status, 400, password);
    assert.equal(res.body.message, message, password);
    assert.equal(res.body.data.field, field, password);
  }
  for (const [confirm, message] of [["Brisk7!Wombat-Hx", "Confirm password must be the same as the new password."], ["", "Please confirm the new password."]]) {
    const res = await admin.put("/api/profile", { ...FORM, password: PASSWORD, confirm_password: confirm });
    assert.equal(res.status, 400, confirm);
    assert.equal(res.body.message, message);
    assert.equal(res.body.data.field, "confirm_password");
  }
  /* The username counts as the admin's own word too. */
  const named = await admin.put("/api/profile", { ...FORM, username: "kestrel_ops", password: "Kestrel7!Wombat-Hq", confirm_password: "Kestrel7!Wombat-Hq" });
  assert.equal(named.status, 400);
  assert.equal(named.body.message, personal);
  assert.equal(named.body.data.field, "password");
  assert.deepEqual(writes(), [], "a refused password writes nothing, to the sign-in service or to dtm_user");
  for (const ok of [PASSWORD, BLOCK.repeat(8)]) {
    const res = await admin.put("/api/profile", { ...FORM, password: ok, confirm_password: ok });
    assert.equal(res.status, 200, `${ok.length} characters: ${res.body.message}`);
  }
});

test("a password chosen under the older, shorter rule still signs in: the rule is only for a NEW password", async () => {
  /* The sign-in stub accepts the two-character "pw"; as() signs in with it and would fail here if sign-in applied the new rule. */
  const admin = await as(1, { code: true });
  assert.equal((await admin.get("/api/profile")).status, 200);
});

test("with the code: the sign-in service first (surname, mobile, password), then dtm_user's masked copies; the log never holds the password or a real value", async () => {
  const res = await (await as(1, { code: true })).put("/api/profile", { ...FORM, lastname: "Sharma", mobile: "0498 765 432", password: PASSWORD, confirm_password: PASSWORD });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.message, "Saved - Surname, Mobile, Password.");
  assert.deepEqual(names(), ["lookup", "owners", "laravel", "main"], "read, duplicate check, the sign-in service, then the main row");
  const laravelCall = calls.find((c) => c.name === "laravel");
  assert.deepEqual(laravelCall.values, { lastname: "Sharma", mobile: "0498765432" });
  assert.equal(laravelCall.password, PASSWORD);
  assert.equal(calls.find((c) => c.name === "owners").exceptId, 1, "the admin's own number is not a clash");
  assert.deepEqual(calls.find((c) => c.name === "main").fields, { lastname: "S*****", mobile: "04******32", countrycode: "AU" });
  const logRow = db.tables.ActivityLog.at(-1);
  const everything = JSON.stringify(logRow);
  assert.doesNotMatch(everything, /Brisk7!Wombat-Hq|Sharma|0498765432|Arora|0412345678/, "no password and no real value in dtm_log");
  assert.match(logRow.description, /Password/);
});

test("a name change rides along to the sign-in service when that is written anyway, so its copy stays in step", async () => {
  const res = await (await as(1, { code: true })).put("/api/profile", { ...FORM, firstname: "Rohan", lastname: "Sharma" });
  assert.equal(res.status, 200);
  assert.deepEqual(calls.find((c) => c.name === "laravel").values, { lastname: "Sharma", firstname: "Rohan" });
  assert.deepEqual(calls.find((c) => c.name === "main").fields, { firstname: "Rohan", lastname: "S*****" });
});

test("the same surname or number typed again is not a change; a blank cannot replace a real one; the app's AU mobile rule", async () => {
  const admin = await as(1, { code: true });
  let res = await admin.put("/api/profile", { ...FORM, lastname: "Arora", mobile: "+61 412 345 678" });
  assert.equal(res.status, 400);
  assert.equal(res.body.message, "Nothing has changed.");
  res = await admin.put("/api/profile", { ...FORM, lastname: "" });
  assert.equal(res.body.message, "Please enter your surname.");
  res = await admin.put("/api/profile", { ...FORM, mobile: "" });
  assert.equal(res.body.message, "Please enter your mobile number.");
  res = await admin.put("/api/profile", { ...FORM, mobile: "0512345678" });
  assert.equal(res.body.message, "Please enter a valid Australian phone number.");
  res = await admin.put("/api/profile", { ...FORM, lastname: "Sh4rma" });
  assert.equal(res.body.message, "Surname can only contain letters, spaces and ' - . characters");
  assert.deepEqual(writes(), []);
});

test("a mobile already linked to another account is refused with the app's message", async () => {
  owners = { ok: true, ids: [777] };
  const res = await (await as(1, { code: true })).put("/api/profile", { ...FORM, mobile: "0498765432" });
  assert.equal(res.status, 400);
  assert.equal(res.body.message, "Mobile number already linked to another account. Please use a different number.");
  assert.equal(res.body.data.field, "mobile");
  assert.deepEqual(writes(), []);
});

test("sign-in service trouble: window ended -> 403; unreadable -> 503; no record -> 409; a failed write -> nothing changed", async () => {
  const admin = await as(1, { code: true });
  for (const [answer, status, type] of [
    [{ ok: false, reason: "access_ended" }, 403, "identity_locked"],
    [{ ok: false, reason: "unavailable" }, 503, "identity_unavailable"],
    [{ ok: true, byId: new Map() }, 409, "identity_missing"],
  ]) {
    lookupAnswer = answer;
    const res = await admin.put("/api/profile", { ...FORM, lastname: "Sharma" });
    assert.equal(res.status, status, JSON.stringify(answer));
    assert.equal(res.body.type, type);
  }
  lookupAnswer = null;
  writeResult = { ok: false, reason: "unreachable" };
  const res = await admin.put("/api/profile", { ...FORM, firstname: "Rohan", lastname: "Sharma" });
  assert.equal(res.status, 503);
  assert.match(res.body.message, /Nothing was changed/);
  assert.equal(calls.some((c) => c.name === "main"), false, "the main row is not touched when the sign-in service refused");
});

test("the main save fails after the sign-in service was written: it is put back; a new password cannot be taken back, so the answer says so", async () => {
  const admin = await as(1, { code: true });
  failMain = true;
  let res = await admin.put("/api/profile", { ...FORM, firstname: "Rohan", lastname: "Sharma" });
  assert.equal(res.status, 500);
  assert.match(res.body.message, /Nothing was changed/);
  assert.equal(calls.filter((c) => c.name === "restore").length, 1);
  calls = [];
  res = await admin.put("/api/profile", { ...FORM, firstname: "Rohan", password: PASSWORD, confirm_password: PASSWORD });
  assert.equal(res.status, 500);
  assert.match(res.body.message, /new password was saved/);
});

/* ===================== the SQL ===================== */

test("the SQL: the admin's own row, the countries, dtm_user's column sizes and the update - every value bound, only the page's columns written", async () => {
  for (const k of ["one", "countries", "countryExists", "columns", "update"]) queries[k] = saved[k];
  const seen = [];
  const keep = sequelize.query;
  sequelize.query = async (sql, options = {}) => {
    seen.push({ sql: String(sql).replace(/\s+/g, " ").trim(), replacements: options.replacements || {} });
    return [[{ id: 1 }], { affectedRows: 1 }];
  };
  try {
    await queries.one(1);
    await queries.countries();
    await queries.countryExists(13);
    await queries.columns();
    await queries.update(1, { firstname: "Rohan", password: "x", email: "y", is_deleted: "1", country: 99 });
  } finally {
    sequelize.query = keep;
  }
  assert.match(seen[0].sql, /^SELECT id, firstname, lastname, username, email, phone, mobile, fax, address, suburb, state, country, postcode, is_deleted FROM dtm_user WHERE id = :id LIMIT 1$/);
  assert.deepEqual(seen[0].replacements, { id: 1 });
  assert.equal(seen[1].sql, "SELECT id, country_name FROM dtm_country ORDER BY id");
  assert.equal(seen[2].sql, "SELECT id FROM dtm_country WHERE id = :id LIMIT 1");
  assert.match(seen[3].sql, /FROM information_schema\.COLUMNS WHERE TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = 'dtm_user' AND COLUMN_NAME IN \(:names\)/);
  assert.equal(seen[4].sql, "UPDATE dtm_user SET `firstname` = :firstname, `country` = :country WHERE id = :id");
  assert.deepEqual(seen[4].replacements, { firstname: "Rohan", country: 99, id: 1 }, "password, email and is_deleted are never written from here");
});
