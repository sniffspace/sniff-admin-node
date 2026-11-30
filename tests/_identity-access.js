// CHANGE-2820 - test helper. Real contact details now need an access code, so a
// test that is about something else (the list's shape, the export's filters, a
// permission) says "this session has entered its code" in one line instead of
// walking the code flow again. The flow itself is proven in
// identity-access-qc.test.js, and what stays hidden WITHOUT a code in
// identity-masking-qc.test.js.
const access = require("../src/services/identity-access.service");

/** The session id inside an admin bearer token (its `aid` claim). */
const sessionIdOf = (token) => Number(JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString()).aid);

/** Marks this token's session as having entered its access code (Laravel's token is a stand-in). */
const unlock = (token) => {
  const claims = JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString());
  const authId = Number(claims.aid);
  access.grant(authId, { adminId: Number(claims.sub), token: "TEST-LARAVEL-TOKEN" });
  return authId;
};

module.exports = { unlock, sessionIdOf, access };
