// Admin users + Roles QC. Same tables as myAdmin (dtm_rolls, dtm_roll_action,
// dtm_module_action, dtm_user), no new rows of the admin's own, every guard.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const helper = require("../src/modules/auth/auth.helper");
const { ACTIONS: PERMISSION_ACTIONS, PERMISSIONS, pairKey } = require("../src/config/permissions");
const fakeDb = require("./_fake-db");
const { unlock: unlockIdentityAccess } = require("./_identity-access");
const { identity } = require("../src/services/identity.service");

const PASSWORD = "pw-123";
const SYDNEY_STAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 5, name: "Operation Manager", access_level: "admin", access_type: "selected" },
  { id: 6, name: "Customer", access_level: "front", access_type: "all" },
  { id: 7, name: "Operator", access_level: "admin", access_type: "selected" },
  { id: 8, name: "Legacy Exclude", access_level: "admin", access_type: "exclude" },
  { id: 9, name: "People Admin", access_level: "admin", access_type: "selected" },
  { id: 10, name: "Unused", access_level: "admin", access_type: "selected" },
];
const ACTIONS = [
  { id: 36, module_key: "mod_banner", action: "banner_list" },
  { id: 79, module_key: "mod_user", action: "set_modules" },
  { id: 81, module_key: "mod_user", action: "access_list" },
  { id: 83, module_key: "mod_user", action: "user_list" },
  { id: 84, module_key: "mod_user", action: "user_edit" },
  { id: 85, module_key: "mod_user", action: "user_add" },
  { id: 86, module_key: "mod_user", action: "change_status" },
  { id: 152, module_key: "mod_adminspace", action: "space_list" },
  { id: 161, module_key: "mod_adminspace", action: "space_edit" },
  { id: 176, module_key: "mod_adminbooking", action: "booking_list" },
  { id: 178, module_key: "mod_adminbooking", action: "booking_view" },
  { id: 182, module_key: "mod_adminbooking", action: "booking_view" },
];
const GRANTS = [
  { roll_id: 5, action_id: 36 },
  { roll_id: 5, action_id: 83 },
  { roll_id: 7, action_id: 152 },
  { roll_id: 7, action_id: 176 },
  { roll_id: 9, action_id: 83 },
  { roll_id: 9, action_id: 84 },
  { roll_id: 10, action_id: 152 },
];
const person = (id, extra) => ({ id, firstname: `First${id}`, lastname: "L****", email: `u${id}***@e****.com`, roll_id: 6, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1", last_login_time: null, ...extra });
const USERS = [
  person(1, { roll_id: 1 }),
  person(2, { roll_id: 1, is_2fa_enable: "1" }),
  person(3, { roll_id: 7 }),
  person(4, {}),
  person(5, { roll_id: 5, active: "0" }),
  person(6, { roll_id: 9 }),
  person(11, { active: "0" }),
];

let db;
const realCheck = laravel.checkEmailPassword;
beforeEach(() => {
  helper.resetLockouts();
  db = fakeDb.install({ Roll: ROLES, ModuleAction: ACTIONS, RollAction: GRANTS, User: USERS });
  // The fake Laravel signs in "u<id>@test" for any seeded id; user 2's email code is switched off for these tests.
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@test\.example$/.exec(email)?.[1]);
    return id && password === PASSWORD ? { result: "valid", user: { id, email, lastname: "Real" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  laravel.checkEmailPassword = realCheck;
});

const tokenFor = async (id) => {
  const res = await request(app).post("/api/auth/sign-in").send({ email: `u${id}@test.example`, password: PASSWORD });
  assert.equal(res.status, 200, `sign-in for ${id}: ${JSON.stringify(res.body)}`);
  return res.body.data.token;
};
const as = (token) => ({
  get: (url) => request(app).get(url).set("Authorization", `Bearer ${token}`),
  post: (url, body) => request(app).post(url).set("Authorization", `Bearer ${token}`).send(body),
  put: (url, body) => request(app).put(url).set("Authorization", `Bearer ${token}`).send(body),
  patch: (url, body) => request(app).patch(url).set("Authorization", `Bearer ${token}`).send(body),
  delete: (url) => request(app).delete(url).set("Authorization", `Bearer ${token}`),
});
const grantsOf = (rollId) => db.tables.RollAction.filter((r) => r.roll_id === rollId).map((r) => r.action_id).sort((a, b) => a - b);

/* ===================== access control ===================== */

test("every route needs a session (401) and its own permission (403)", async () => {
  for (const [method, url] of [["get", "/api/roles"], ["post", "/api/roles"], ["get", "/api/admins"], ["patch", "/api/admins/3"]]) {
    const res = await request(app)[method](url).send({});
    assert.equal(res.status, 401, `${method} ${url}`);
  }
  const operator = as(await tokenFor(3)); // Operator: spaces.view + bookings.view only
  for (const res of [await operator.get("/api/roles"), await operator.get("/api/admins"), await operator.post("/api/roles", { name: "X" })]) {
    assert.equal(res.status, 403);
    assert.equal(res.body.type, "permission");
  }
  db.tables.User.find((u) => u.id === 2).is_2fa_enable = "0";
});

/* ===================== roles ===================== */

test("GET /roles: only admin roles, with users, permissions read through myAdmin's rows, and the catalogue", async () => {
  const admin = as(await tokenFor(1));
  const res = await admin.get("/api/roles");
  assert.equal(res.status, 200);
  const byId = Object.fromEntries(res.body.data.rows.map((r) => [r.id, r]));
  assert.deepEqual(Object.keys(byId).map(Number), [1, 5, 7, 8, 9, 10], "the Customer role is not an admin role");
  assert.equal(byId[1].full_access, true);
  assert.equal(byId[1].permissions.length, PERMISSIONS.length);
  assert.equal(byId[1].users, 2);
  assert.deepEqual(byId[7].permissions, ["spaces.view", "bookings.view"]);
  assert.deepEqual(byId[5].permissions, ["admins.view"], "banner_list maps to nothing; user_list -> admins.view");
  const cat = Object.fromEntries(res.body.data.catalogue.map((c) => [c.key, c]));
  assert.equal(cat["spaces.edit"].assignable, true);
  assert.deepEqual(PERMISSION_ACTIONS["spaces.calendar"].map(([module, action]) => pairKey(module, action)), ["mod_adminspace/display_calender", "mod_adminspace/update_calender"]);
  assert.equal(cat["spaces.calendar"].full_access_only, false);
  assert.ok(res.body.data.catalogue.every(entry => !Object.hasOwn(entry, "myadmin_actions")));
  assert.equal(cat["bookings.refund"].assignable, false, "no myAdmin action -> full-access roles only");
});

test("POST /roles: validation, duplicate names (any case), unknown and unassignable permissions", async () => {
  const admin = as(await tokenFor(1));
  const bad = [
    [{}, /enter a role name/],
    [{ name: "A" }, /at least 2/],
    [{ name: "x".repeat(101) }, /100 characters/],
    [{ name: "Ops <script>" }, /letters, numbers/],
    [{ name: "Ops", permissions: ["spaces.fly"] }, /not recognised/],
    [{ name: "Ops", permissions: ["spaces.view", "spaces.view"] }, /listed twice/],
  ];
  for (const [body, message] of bad) {
    const res = await admin.post("/api/roles", body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.body.message, message);
  }
  const dup = await admin.post("/api/roles", { name: "  operator " });
  assert.equal(dup.status, 409);
  assert.match(dup.body.message, /already exists/);

  const unassignable = await admin.post("/api/roles", { name: "Refunds", permissions: ["bookings.refund", "spaces.view"] });
  assert.equal(unassignable.status, 400);
  assert.match(unassignable.body.message, /bookings\.refund is only available to full-access roles/);
  assert.deepEqual(unassignable.body.data.permissions, ["bookings.refund"]);
  assert.equal(db.tables.Roll.length, ROLES.length, "nothing written for any refusal");
});

test("the in-memory tables are as strict as MySQL: a role row without an id is refused", async () => {
  const models = require("../src/models");
  await assert.rejects(models.Roll.create({ name: "No id", access_level: "admin", access_type: "selected" }), /Column 'id' cannot be null/);
});

test("POST /roles: creates myAdmin's own shape and links EVERY matching action row (both booking_view rows)", async () => {
  const admin = as(await tokenFor(1));
  const res = await admin.post("/api/roles", { name: "Bookings Desk", permissions: ["bookings.view", "spaces.view"] });
  assert.equal(res.status, 201);
  assert.equal(res.body.type, "role_created");
  assert.match(res.body.message, /“Bookings Desk” has been created/);
  const role = db.tables.Roll.find((r) => r.name === "Bookings Desk");
  assert.equal(role.id, 11, "staging's dtm_rolls.id is not auto-increment: the next id is MAX(id) + 1, taken in the transaction");
  assert.equal(role.access_level, "admin");
  assert.equal(role.access_type, "selected");
  assert.match(role.created_date, SYDNEY_STAMP);
  assert.deepEqual(grantsOf(role.id), [152, 176, 178, 182]);
  assert.deepEqual(res.body.data.role.permissions, ["spaces.view", "bookings.view"]);
  const logRow = db.tables.ActivityLog.at(-1);
  assert.equal(logRow.log_type, "Admin role created");
  assert.equal(logRow.user_name, "First1 L****", "the actor is named as stored (masked), like live's rows");
});

test("PUT /roles/:id: rewrites only managed links - the banner link the new admin knows nothing about survives", async () => {
  const admin = as(await tokenFor(1));
  const res = await admin.put("/api/roles/5", { permissions: ["spaces.edit"] });
  assert.equal(res.status, 200);
  assert.deepEqual(grantsOf(5), [36, 161], "user_list removed, space_edit added, banner_list (36) untouched");
  assert.deepEqual(res.body.data.role.permissions, ["spaces.edit"]);
  const logRow = db.tables.ActivityLog.at(-1);
  assert.equal(logRow.log_type, "Admin role updated");
  assert.deepEqual(JSON.parse(logRow.save_old_data).permissions, ["admins.view"]);
  assert.deepEqual(JSON.parse(logRow.save_new_data).permissions, ["spaces.edit"]);

  const rename = await admin.put("/api/roles/5", { name: "Ops Team" });
  assert.equal(rename.status, 200);
  assert.deepEqual(grantsOf(5), [36, 161], "a rename keeps the grants");
  assert.equal((await admin.put("/api/roles/5", { name: "administrator" })).status, 409);
  assert.equal((await admin.put("/api/roles/5", {})).status, 400);
});

test("PUT /roles/:id: full access on/off; exclude roles are refused; unknown and customer roles are 404", async () => {
  const admin = as(await tokenFor(1));
  const full = await admin.put("/api/roles/7", { full_access: true });
  assert.equal(full.status, 200);
  assert.equal(db.tables.Roll.find((r) => r.id === 7).access_type, "all");
  const back = await admin.put("/api/roles/7", { full_access: false, permissions: ["spaces.view"] });
  assert.equal(back.status, 200);
  assert.equal(db.tables.Roll.find((r) => r.id === 7).access_type, "selected");
  assert.deepEqual(back.body.data.role.permissions, ["spaces.view"]);
  assert.deepEqual(grantsOf(7), [152]);
  assert.equal((await admin.put("/api/roles/8", { name: "X Y" })).status, 409);
  assert.equal((await admin.put("/api/roles/6", { name: "X Y" })).status, 404);
  assert.equal((await admin.put("/api/roles/999", { name: "X Y" })).status, 404);
  assert.equal((await admin.put("/api/roles/abc", { name: "X Y" })).status, 400);
});

test("self-lockout and the last full-access admin are protected", async () => {
  const admin = as(await tokenFor(1));
  const lock = await admin.put("/api/roles/1", { full_access: false, permissions: ["spaces.view"] });
  assert.equal(lock.status, 409);
  assert.equal(lock.body.type, "self_lockout");

  // user 2 is the other full-access admin; with them deactivated, role 1 is the only one left.
  db.tables.User.find((u) => u.id === 2).active = "0";
  const last = await admin.put("/api/roles/1", { full_access: false, permissions: ["roles.edit", "admins.view"] });
  assert.equal(last.status, 409);
  assert.equal(last.body.type, "last_full_access");
  assert.equal(db.tables.Roll.find((r) => r.id === 1).access_type, "all", "unchanged");
});

test("DELETE /roles/:id: in use -> 409 with the count; full access -> 409; unused -> deleted with its links", async () => {
  const admin = as(await tokenFor(1));
  const inUse = await admin.delete("/api/roles/7");
  assert.equal(inUse.status, 409);
  assert.match(inUse.body.message, /held by 1 person/);
  assert.equal((await admin.delete("/api/roles/1")).status, 409);
  assert.equal((await admin.delete("/api/roles/6")).status, 404);
  const gone = await admin.delete("/api/roles/10");
  assert.equal(gone.status, 200);
  assert.equal(db.tables.Roll.some((r) => r.id === 10), false);
  assert.deepEqual(grantsOf(10), []);
});

/* ===================== admin users ===================== */

test("GET /admins: admin-role accounts only, and every filter, search, sort and page works on the server", async () => {
  const admin = as(await tokenFor(1));
  const all = await admin.get("/api/admins");
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.data.rows.map((r) => r.id), [1, 2, 3, 5, 6], "customers (4, 11) are not listed");
  assert.equal(all.body.data.total, 5);
  assert.deepEqual(all.body.data.rows[0].role, { id: 1, name: "Administrator" });

  const ids = async (qs) => (await admin.get(`/api/admins?${qs}`)).body.data.rows.map((r) => r.id);
  assert.deepEqual(await ids("role_id=1"), [1, 2]);
  assert.deepEqual(await ids("active=0"), [5]);
  assert.deepEqual(await ids("two_fa=1"), [2]);
  assert.deepEqual(await ids("role_id=1&two_fa=1"), [2], "filters combine");
  assert.deepEqual(await ids("role_id=7&active=0"), [], "an impossible combination is an empty list, not an error");
  assert.deepEqual(await ids("search=operator"), [3], "search by role name");
  assert.deepEqual(await ids("search=first6"), [6], "search by first name, any case");
  assert.deepEqual(await ids("search=5"), [5], "search by id");
  assert.deepEqual(await ids("sort=id&order=desc"), [6, 5, 3, 2, 1]);
  const paged = await admin.get("/api/admins?per_page=10&page=2");
  assert.deepEqual(paged.body.data.rows, []);
  assert.equal(paged.body.data.total, 5);
  assert.equal(paged.body.data.total_pages, 1);

  for (const qs of ["per_page=7", "sort=password", "active=yes", "two_fa=2", "role_id=x", "colour=red"]) {
    assert.equal((await admin.get(`/api/admins?${qs}`)).status, 400, qs);
  }
});

test("CHANGE-2820: an admin's email and surname are masked in the list before the access code, and real after it until the window ends (owner, 4 Dec 2026)", async () => {
  const savedLookup = identity.lookup;
  const savedForList = identity.forList;
  const real = (ids) => new Map(ids.map((id) => [Number(id), { email: `real${id}@example.test`, lastname: `Surname${id}`, unreadable: false }]));
  let listReads = 0;
  identity.lookup = async (ids) => ({ ok: true, byId: real(ids) });
  identity.forList = async (ids) => {
    listReads += 1;
    return { ok: true, byId: real(ids), pending: new Set() };
  };
  try {
    const token = await tokenFor(1);
    const admin = as(token);

    const masked = await admin.get("/api/admins");
    const row = masked.body.data.rows.find((r) => r.id === 2);
    assert.equal(row.email, "u2***@e****.com", "the stored masked copy, never the real one");
    assert.equal(row.lastname, "L****");
    assert.equal(row.identity, "masked");
    assert.equal(masked.body.data.identity_revealed, false);
    assert.doesNotMatch(JSON.stringify(masked.body), /real\d+@example\.test|Surname\d/);

    assert.equal(listReads, 0, "nothing is read before the code");

    unlockIdentityAccess(token);
    /* Owner, 4 Dec 2026: after the code the list shows real details too (replacing the 26 Nov rule). */
    const real2 = await admin.get("/api/admins");
    const realRow = real2.body.data.rows.find((r) => r.id === 2);
    assert.deepEqual([realRow.email, realRow.lastname, realRow.identity], ["real2@example.test", "Surname2", "ok"]);
    assert.equal(real2.body.data.identity_revealed, true);
    assert.equal(real2.body.data.identity_pending, 0);
    assert.equal(listReads, 1);
  } finally {
    identity.lookup = savedLookup;
    identity.forList = savedForList;
  }
});

test("PATCH /admins/:id: role, active and email code - with self-protection and session ending", async () => {
  const admin = as(await tokenFor(1));
  assert.equal((await admin.patch("/api/admins/1", { roll_id: 7 })).body.type, "self_change");
  assert.equal((await admin.patch("/api/admins/1", { active: "0" })).body.type, "self_change");

  const twoFa = await admin.patch("/api/admins/3", { is_2fa_enable: "1" });
  assert.equal(twoFa.status, 200);
  assert.equal(db.tables.User.find((u) => u.id === 3).is_2fa_enable, "1");
  assert.equal(twoFa.body.data.is_2fa_enable, "1");

  const toCustomer = await admin.patch("/api/admins/3", { roll_id: 6 });
  assert.equal(toCustomer.status, 400, "a role change stays among admin roles; removing access is DELETE");
  assert.equal((await admin.patch("/api/admins/4", { active: "0" })).status, 404, "a customer is not an admin user");
  assert.equal((await admin.patch("/api/admins/3", {})).status, 400);
  assert.equal((await admin.patch("/api/admins/3", { active: "maybe" })).status, 400);

  // Deactivating ends the person's open new-admin sessions at once; the old admin's rows are not touched.
  const victim = await tokenFor(3);
  db.tables.UserAuth.push({ id: 900, user_id: 3, twofa_key: "legacy-encrypted-key", islogout: 0 });
  const off = await admin.patch("/api/admins/3", { active: "0" });
  assert.equal(off.status, 200);
  assert.equal((await as(victim).get("/api/auth/me")).status, 401);
  assert.equal(db.tables.UserAuth.find((r) => r.id === 900).islogout, 0, "myAdmin's own session row left alone");
  const logRow = db.tables.ActivityLog.at(-1);
  assert.equal(logRow.log_type, "Admin user updated");
  assert.deepEqual(JSON.parse(logRow.save_new_data), { roll_id: 7, active: "0", is_2fa_enable: "1" });
});

test("the last active full-access admin cannot be demoted or removed by a narrower admin", async () => {
  db.tables.User.find((u) => u.id === 1).active = "0"; // user 2 is now the only active full admin
  db.tables.User.find((u) => u.id === 2).is_2fa_enable = "0";
  // People Admin (role 9: user_list + user_edit -> admins.view + admins.edit) acts.
  const people = as(await tokenFor(6));
  const demote = await people.patch("/api/admins/2", { roll_id: 7 });
  assert.equal(demote.status, 409);
  assert.equal(demote.body.type, "last_full_access");
  const remove = await people.delete("/api/admins/2");
  assert.equal(remove.status, 409);
  assert.equal(db.tables.User.find((u) => u.id === 2).roll_id, 1, "unchanged");
});

test("POST /admins grants a role to an existing account by id; DELETE takes it away (customer role), never deleting the account", async () => {
  const admin = as(await tokenFor(1));
  assert.equal((await admin.post("/api/admins", { user_id: 999, roll_id: 7 })).status, 404);
  assert.equal((await admin.post("/api/admins", { user_id: 11, roll_id: 7 })).status, 409, "deactivated account");
  assert.equal((await admin.post("/api/admins", { user_id: 3, roll_id: 7 })).status, 409, "already an admin");
  assert.equal((await admin.post("/api/admins", { user_id: 4, roll_id: 6 })).status, 400, "the customer role is not an admin role");
  assert.equal((await admin.post("/api/admins", { user_id: 4 })).status, 400);

  const granted = await admin.post("/api/admins", { user_id: 4, roll_id: 7 });
  assert.equal(granted.status, 201);
  assert.match(granted.body.message, /Account 4 is now Operator/);
  assert.equal(db.tables.User.find((u) => u.id === 4).roll_id, 7);
  assert.equal(db.tables.ActivityLog.at(-1).log_type, "Admin access granted");

  assert.equal((await admin.delete("/api/admins/1")).body.type, "self_change");
  const usersBefore = db.tables.User.length;
  const revoked = await admin.delete("/api/admins/4");
  assert.equal(revoked.status, 200);
  assert.equal(db.tables.User.find((u) => u.id === 4).roll_id, 6);
  assert.equal(db.tables.User.length, usersBefore, "the account is never deleted");
  assert.equal(db.tables.ActivityLog.at(-1).log_type, "Admin access removed");
});

test("POST /admins/:id/sign-out ends that person's new-admin sessions and says how many", async () => {
  const admin = as(await tokenFor(1));
  await tokenFor(3);
  await tokenFor(3);
  const res = await admin.post("/api/admins/3/sign-out", {});
  assert.equal(res.status, 200);
  assert.equal(res.body.data.ended, 2);
  assert.match(res.body.message, /2 sessions have been ended/);
  const again = await admin.post("/api/admins/3/sign-out", {});
  assert.equal(again.body.message, "There were no open sessions.");
});
