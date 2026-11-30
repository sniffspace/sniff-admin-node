// Signing in through the SniffSpace sign-in page (sniff-new-authentication), the way myAdmin
// does (owner, 2026-11-26). The admin is sent to ADMIN_AUTH_URL?app=new-admin, signs in there
// (password and, when switched on, the emailed code), and comes back with chkkey + token -
// exactly what myAdmin's validate_2fector_admin receives. chkkey is the dtm_user_auth.2fa_key
// the sign-in page wrote, encrypted by its CryptoHelper; token is the encryption service's token.
// Everything runs in memory with Laravel stubbed: nothing is sent, no database is touched.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authApp = require("../src/services/auth-app.service");
const fakeDb = require("./_fake-db");
const models = require("../src/models");

const AUTH_URL = "http://auth.test/sniff-new-authentication/admin";
const KEY = "abcdefghijklmnopqrstuvwxyz012345";
const SIGN_IN_KEY = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";
const TOKEN = "ab".repeat(32);
const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 6, name: "Customer", access_level: "front", access_type: "all" },
];
const user = (id, extra = {}) => ({ id, firstname: "Admin", lastname: "O****", email: "pd***@g****.com", roll_id: 1, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1", last_login_time: null, ...extra });
// The row the sign-in page writes in afterlogin(): its own key, the admin's encrypted address and password.
const signInRow = (extra = {}) => ({ id: 50, twofa_key: SIGN_IN_KEY, user_id: 1, username: "ENC-EMAIL", password: "ENC-PASSWORD", islogout: 0, login_time: "2026-11-26 09:00:00", logout_time: null, timezone: null, ...extra });

let db;
let checks;
let laravelMode;
const realCheck = laravel.checkUserAuth;
const realPassword = laravel.checkEmailPassword;

beforeEach(() => {
  process.env.ADMIN_AUTH_URL = AUTH_URL;
  process.env.AUTH_APP_CRYPTO_KEY = KEY;
  db = fakeDb.install({
    Roll: ROLES,
    User: [user(1), user(3, { roll_id: 6 }), user(4, { emailverification: "0" }), user(5, { active: "0" })],
    UserAuth: [signInRow()],
    ModuleAction: [],
    RollAction: [],
  });
  checks = [];
  laravelMode = "normal";
  laravel.checkUserAuth = async (userId, token) => {
    checks.push({ userId, token });
    if (laravelMode === "down") return { result: "unavailable", reason: "timeout" };
    if (laravelMode === "rejects" || token !== TOKEN) return { result: "invalid" };
    const id = laravelMode === "other-user" ? 999 : Number(userId);
    return { result: "valid", user: { id, email: `real${id}@sniffspace.example`, lastname: "Owner" } };
  };
  laravel.checkEmailPassword = async () => {
    throw new Error("the password check must not run while the sign-in page is in use");
  };
});
afterEach(() => {
  db.restore();
  laravel.checkUserAuth = realCheck;
  laravel.checkEmailPassword = realPassword;
  delete process.env.ADMIN_AUTH_URL;
  delete process.env.AUTH_APP_CRYPTO_KEY;
});

const back = (body) => request(app).post("/api/auth/auth-app").send(body);
const link = (key = SIGN_IN_KEY) => ({ chkkey: authApp.encrypt(key), token: TOKEN });
const row50 = () => db.tables.UserAuth.find((r) => r.id === 50);
const ourSessions = () => db.tables.UserAuth.filter((r) => String(r.twofa_key).startsWith("node-admin:"));

/* ===================== coming back from the sign-in page ===================== */

test("a fresh link signs the admin in: a session of our own, the sign-in page's row closed and its stored password wiped", async () => {
  const res = await back({ ...link(), timezone: "Australia/Sydney" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.status, "signed_in");
  assert.equal(res.body.data.user.email, "real1@sniffspace.example", "the real address comes from Laravel, not the masked copy");
  assert.deepEqual(checks, [{ userId: 1, token: TOKEN }], "the token is checked for the row's own user");

  const closed = row50();
  assert.equal(Number(closed.islogout), 1);
  assert.equal(closed.username, "");
  assert.equal(closed.password, "", "the encrypted password is not left in dtm_user_auth");
  assert.match(String(closed.logout_time), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(ourSessions().length, 1);

  const me = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${res.body.data.token}`);
  assert.equal(me.status, 200);
  const login = db.tables.LoginLog.at(-1);
  assert.equal(login.login_method, "auth_app");
  assert.equal(login.summary, "Signed in to the admin panel through the SniffSpace sign-in page");
  assert.equal(db.tables.ActivityLog.at(-1).log_type, "Login success");
});

test("a link works once: the same link again is refused and makes no second session", async () => {
  assert.equal((await back(link())).status, 200);
  const again = await back(link());
  assert.equal(again.status, 401);
  assert.equal(again.body.type, "link_used");
  assert.equal(again.body.message, "This sign-in link has already been used. Please sign in again.");
  assert.equal(ourSessions().length, 1);
});

test("a row the sign-in page already closed is refused", async () => {
  row50().islogout = 1;
  const res = await back(link());
  assert.equal(res.status, 401);
  assert.equal(res.body.type, "link_used");
  assert.equal(checks.length, 0, "Laravel is not asked");
  assert.equal(ourSessions().length, 0);
});

test("two returns racing for one link: only the one that closes the row signs in", async () => {
  /* The other request closed the row between our read and our update (MySQL: 0 rows changed). */
  const realUpdate = models.UserAuth.update;
  models.UserAuth.update = async () => [0];
  try {
    const res = await back(link());
    assert.equal(res.status, 401);
    assert.equal(res.body.type, "link_used");
  } finally {
    models.UserAuth.update = realUpdate;
  }
  assert.equal(checks.length, 0, "Laravel is not asked for a link that was not ours to use");
  assert.equal(ourSessions().length, 0);
});

test("one of the admin's OWN session rows can never be used as a sign-in link", async () => {
  /* Our session rows carry 2fa_key "node-admin:<hash>"; only the sign-in page's own keys (a uuid) are links. */
  db.tables.UserAuth.push(signInRow({ id: 70, twofa_key: "node-admin:abc", username: "", password: "" }));
  const res = await back({ chkkey: authApp.encrypt("node-admin:abc"), token: TOKEN });
  assert.equal(res.status, 401);
  assert.equal(res.body.type, "link_invalid");
  assert.equal(Number(db.tables.UserAuth.find((r) => r.id === 70).islogout), 0, "that session is not closed by it");
  assert.equal(checks.length, 0);
});

test("a key that is not the sign-in page's, or no row at all, is refused and nothing is written", async () => {
  for (const chkkey of [authApp.encrypt("not-a-sign-in-key"), authApp.encrypt("node-admin:abc"), "bm90IHJlYWwgYXQgYWxs", authApp.encrypt("11111111-2222-4333-8444-555555555555")]) {
    const res = await back({ chkkey, token: TOKEN });
    assert.equal(res.status, 401, chkkey);
    assert.ok(["link_invalid", "link_used"].includes(res.body.type), res.body.type);
  }
  assert.equal(Number(row50().islogout), 0, "the real row is untouched");
  assert.equal(row50().password, "ENC-PASSWORD");
  assert.equal(checks.length, 0);
  assert.equal(ourSessions().length, 0);
});

test("Laravel refuses the token, or answers for someone else: refused, the link is spent, no session", async () => {
  laravelMode = "rejects";
  let res = await back(link());
  assert.equal(res.status, 401);
  assert.equal(res.body.type, "link_invalid");
  assert.equal(res.body.message, "This sign-in link is not valid. Please sign in again.");
  assert.equal(Number(row50().islogout), 1, "single use even when it fails");

  db.tables.UserAuth.push(signInRow({ id: 51, twofa_key: "0f8fad5b-d9cb-469f-a165-70867728950e" }));
  laravelMode = "other-user";
  res = await back(link("0f8fad5b-d9cb-469f-a165-70867728950e"));
  assert.equal(res.status, 401);
  assert.equal(res.body.type, "link_invalid");
  assert.equal(ourSessions().length, 0);
});

test("Laravel unreachable: 503 with a 'try again' message, no session", async () => {
  laravelMode = "down";
  const res = await back(link());
  assert.equal(res.status, 503);
  assert.equal(res.body.type, "service_unavailable");
  assert.equal(ourSessions().length, 0);
});

test("the same people rule as the password sign-in: a customer, an unverified or a deactivated account is refused", async () => {
  const cases = [
    [3, 403, "not_admin", /cannot sign in to the admin panel/],
    [4, 403, "account_blocked", /email address has not been verified/],
    [5, 403, "account_blocked", /deactivated/],
  ];
  for (const [userId, status, type, message] of cases) {
    const key = `0f8fad5b-d9cb-469f-a165-7086772895${String(userId).padStart(2, "0")}`;
    db.tables.UserAuth.push(signInRow({ id: 60 + userId, twofa_key: key, user_id: userId }));
    const res = await back(link(key));
    assert.equal(res.status, status, `user ${userId}`);
    assert.equal(res.body.type, type);
    assert.match(res.body.message, message);
  }
  assert.equal(ourSessions().length, 0);
});

test("validation: a missing or malformed chkkey or token is 400 with the field named", async () => {
  const bad = [
    [{ token: TOKEN }, "chkkey"],
    [{ chkkey: "abc<script>", token: TOKEN }, "chkkey"],
    [{ chkkey: "x".repeat(600), token: TOKEN }, "chkkey"],
    [{ chkkey: link().chkkey }, "token"],
    [{ chkkey: link().chkkey, token: "not-hex" }, "token"],
    [{ chkkey: link().chkkey, token: "ab".repeat(33) }, "token"],
  ];
  for (const [body, field] of bad) {
    const res = await back(body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
    assert.match(JSON.stringify(res.body), new RegExp(field));
  }
  assert.equal(ourSessions().length, 0);
});

test("without the settings the way back does not exist (404) and the admin's own form keeps working", async () => {
  delete process.env.ADMIN_AUTH_URL;
  const res = await back(link());
  assert.equal(res.status, 404);
  assert.equal(Number(row50().islogout), 0);
});

test("while the sign-in page is in use, the admin's own password steps are closed and point to it", async () => {
  for (const [path, body] of [
    ["/api/auth/sign-in", { email: "owner@sniffspace.example", password: "Correct-Horse-9" }],
    ["/api/auth/verify-code", { challenge_id: "x".repeat(20), code: "123456" }],
    ["/api/auth/resend-code", { challenge_id: "x".repeat(20) }],
  ]) {
    const res = await request(app).post(path).send(body);
    assert.equal(res.status, 403, path);
    assert.equal(res.body.type, "sign_in_elsewhere");
    assert.equal(res.body.message, "Please sign in through the SniffSpace sign-in page.");
    assert.equal(res.body.data.sign_in_url, `${AUTH_URL}?app=new-admin`);
  }
});

/* ===================== the encryption itself ===================== */

test("CryptoHelper compatibility: encrypt then decrypt is the same text, a wrong key gives null, never a throw", () => {
  assert.equal(authApp.decrypt(authApp.encrypt(SIGN_IN_KEY)), SIGN_IN_KEY);
  const made = authApp.encrypt(SIGN_IN_KEY);
  process.env.AUTH_APP_CRYPTO_KEY = "zyxwvutsrqponmlkjihgfedcba543210";
  assert.equal(authApp.decrypt(made), null);
  assert.equal(authApp.decrypt(""), null);
  assert.equal(authApp.decrypt("%%%"), null);
  assert.equal(authApp.decrypt(made.replace(/\+/g, " ")), null, "the right key is needed");
  process.env.AUTH_APP_CRYPTO_KEY = KEY;
  assert.equal(authApp.decrypt(made.replace(/\+/g, " ")), SIGN_IN_KEY, "a '+' turned into a space by a query string still reads");
});
