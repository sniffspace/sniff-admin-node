// The rule for a NEW admin password (owner, 22 Dec 2026): at least 16 characters and hard to guess. The cases
// are shared with the admin screen's own test, so the server and the screen answer in the same words.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Joi = require("joi");
const shared = require("./password-policy.cases.json");
const policy = require("../src/helpers/password-policy.helper");

/** 16 characters of every kind with no repeat and no run; eight of them make the longest password allowed. */
const BLOCK = "Kq7!Zm2#Xw9$Rt4%";

test("the rule answers each shared case with the shared words", () => {
  assert.deepEqual(policy.PASSWORD_MESSAGES, shared.messages);
  for (const c of shared.cases) {
    const expected = c.problem ? shared.messages[c.problem] : null;
    assert.equal(policy.passwordProblem(c.password, c.personal), expected, `${JSON.stringify(c.password)}: ${c.why}`);
  }
});

test("length is counted to the character: 15 refused, 16 and 128 accepted, 129 refused", () => {
  assert.equal(policy.PASSWORD_MIN, 16);
  assert.equal(policy.PASSWORD_MAX, 128);
  assert.equal(policy.passwordProblem(BLOCK.slice(0, 15)), shared.messages.short);
  assert.equal(policy.passwordProblem(BLOCK), null);
  assert.equal(policy.passwordProblem(BLOCK.repeat(8)), null);
  assert.equal(policy.passwordProblem(`${BLOCK.repeat(8)}A`), shared.messages.long);
});

test("anything that is not text is refused, never accepted by accident", () => {
  for (const value of [undefined, null, 1234567890123456, {}, [], true]) assert.equal(policy.passwordProblem(value), shared.messages.short, String(value));
});

test("the form rule gives the same words, reads the account's own words from the form, and can be left empty only where allowed", () => {
  const schema = Joi.object({
    firstname: Joi.string(),
    password: policy.newPasswordRule({ required: true, personal: (form) => [form.firstname] }),
    optional: policy.newPasswordRule({ required: false }),
  });
  const said = (value) => (schema.validate(value).error || { details: [{}] }).details[0];
  assert.equal(said({ password: "Brisk7!Wombat-Hq" }).message, undefined);
  assert.equal(said({ password: "Brisk7!Wombat-Hq", optional: "" }).message, undefined);
  assert.equal(said({ password: "Brisk7!Wombat-H" }).message, shared.messages.short);
  assert.deepEqual(said({ password: "Brisk7!Wombat-H" }).path, ["password"]);
  assert.equal(said({ firstname: "Wombat", password: "Brisk7!Wombat-Hq" }).message, shared.messages.personal);
  assert.equal(said({}).message, "Please enter a password.");
  assert.equal(said({ password: "" }).message, "Please enter a password.");
  assert.equal(said({ password: 12345678901234567 }).message, "Please enter a password.");
  assert.equal(said({ password: "Brisk7!Wombat-Hq", optional: "short" }).message, shared.messages.short);
});
