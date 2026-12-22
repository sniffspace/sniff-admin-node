// Security check (Burp-style review, 22 Dec 2026): the Page manager and the builder read a LARGE body
// (up to 4 MB and 8 MB) - so a visitor with no valid sign-in must be refused BEFORE that body is read,
// not after. Proven with a body that is not JSON: if the parser ran first the answer would be 400 bad_json.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const jwt = require("jsonwebtoken");

const app = require("../src/bootstrap/app");
const session = require("../src/modules/auth/auth.session");

const signed = (secret = process.env.ADMIN_SESSION_SECRET, expiresIn = "5m") =>
  jwt.sign({ sid: "s", aid: 1 }, secret, { algorithm: "HS256", subject: "1", expiresIn, issuer: "sniff-admin-node" });
const post = (path, token) => {
  const r = request(app).post(path).set("Content-Type", "application/json");
  return (token ? r.set("Authorization", `Bearer ${token}`) : r).send("{ this is not json");
};
const admin = (permissions = []) => ({ ok: true, authId: 1, user: { id: 1 }, admin: { id: 1, name: "Test", email: "a@b.test", permissions } });

for (const path of ["/api/pages/anything", "/api/builder/anything"]) {
  test(`${path}: no token is refused with 401 before the body is read`, async () => {
    const res = await post(path);
    assert.equal(res.status, 401);
    assert.equal(res.body.type, "login_token");
  });

  test(`${path}: a token with the wrong signature is refused with 401 before the body is read`, async () => {
    const res = await post(path, signed("some-other-secret-that-is-long-enough-0123456789"));
    assert.equal(res.status, 401);
    assert.equal(res.body.type, "login_token");
  });

  test(`${path}: an expired token is refused with 401 before the body is read`, async () => {
    const res = await post(path, signed(undefined, "-1m"));
    assert.equal(res.status, 401);
    assert.match(res.body.message, /has ended/);
  });

  test(`${path}: a signed-out or deactivated admin is refused before the body is read`, async (t) => {
    t.mock.method(session, "resolveSession", async () => ({ ok: false, reason: "signed_out" }));
    const res = await post(path, signed());
    assert.equal(res.status, 401);
    assert.match(res.body.message, /signed out/);
  });

  test(`${path}: a valid session still reaches the body parser (an honest save is unchanged)`, async (t) => {
    t.mock.method(session, "resolveSession", async () => admin());
    const res = await post(path, signed());
    assert.equal(res.status, 400);
    assert.equal(res.body.type, "bad_json");
  });
}

test("a valid session is looked up once per request, not once for the early check and again on the route", async (t) => {
  const lookup = t.mock.method(session, "resolveSession", async () => admin());
  const res = await request(app).get("/api/pages").set("Authorization", `Bearer ${signed()}`);
  assert.equal(res.status, 403, "no permission: the route's own check still decides");
  assert.equal(res.body.type, "permission");
  assert.equal(lookup.mock.callCount(), 1);
});
