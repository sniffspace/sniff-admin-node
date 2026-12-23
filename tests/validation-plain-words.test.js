const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const Joi = require("joi");
const { validate, plainWords } = require("../src/middlewares/validate.middleware");

/*
 * Owner, 23 Dec 2026: the admin screen showed neither its own message nor the server's - and where
 * the server did answer, it could answer in the validation library's own wording ("reason" is not
 * allowed to be empty). A field's rule that brings its own words keeps them; every other refusal is
 * put into plain words in ONE place, the shared check in front of every route.
 */

/**
 * Sends one body through the shared check the way a route does.
 *
 * @param {Joi.Schema} schema - The route's rule.
 * @param {object} body - What the screen sent.
 * @returns {{status: number, message: string, field: string, passed: boolean}} The refusal the screen receives.
 */
function refusal(schema, body) {
  const answer = {};
  const res = { status(code) { answer.status = code; return this; }, json(sent) { answer.body = sent; return this; } };
  validate(schema)({ body }, res, () => { answer.passed = true; });
  return { status: answer.status, message: answer.body?.message, field: answer.body?.data?.field, passed: Boolean(answer.passed) };
}

const form = Joi.object({
  reason: Joi.string().trim().min(3).max(10).required(),
  amount_cents: Joi.number().integer().min(1).max(500).required(),
  user_id: Joi.number().integer().positive(),
  alert_address: Joi.string().trim().required(),
  status: Joi.string().valid("open", "closed"),
  email: Joi.string().email(),
  tags: Joi.array().items(Joi.string()).max(2).unique(),
  price: Joi.number().precision(2).strict(),
  notes: Joi.string().allow("").pattern(/^[^<>]*$/),
  own: Joi.string().required().messages({ "*": "Please say why." }),
  named: Joi.string().required().label("Host name"),
});
const good = { reason: "Because", amount_cents: 100, alert_address: "Perth", own: "x", named: "Sam" };

test("a rule that brings its own words keeps them", () => {
  assert.equal(refusal(form, { ...good, own: "" }).message, "Please say why.");
  assert.equal(plainWords({ message: "Please say why.", type: "string.empty", path: ["own"], context: { label: "own" } }), "Please say why.");
});

test("a missing or empty field is asked for by its everyday name, at its own field", () => {
  const { reason: _reason, ...withoutReason } = good;
  assert.deepEqual(refusal(form, withoutReason), { status: 400, message: "Please enter the reason.", field: "reason", passed: false });
  assert.equal(refusal(form, { ...good, reason: "   " }).message, "Please enter the reason.");
  assert.equal(refusal(form, { ...good, alert_address: "" }).message, "Please enter the alert address.");
  assert.equal(refusal(form, { ...good, named: "" }).message, "Please enter the Host name.");
});

test("a column-style name loses its technical ending", () => {
  const { amount_cents: _amount, ...withoutAmount } = good;
  assert.equal(refusal(form, withoutAmount).message, "Please enter the amount.");
  assert.equal(refusal(form, { ...good, user_id: "abc" }).message, "Please enter a valid value for the user.");
});

test("length, size and choice limits are said in plain words", () => {
  assert.equal(refusal(form, { ...good, reason: "ab" }).message, "The reason must be at least 3 characters.");
  assert.equal(refusal(form, { ...good, reason: "a".repeat(11) }).message, "The reason cannot be longer than 10 characters.");
  assert.equal(refusal(form, { ...good, amount_cents: 0 }).message, "The amount must be at least 1.");
  assert.equal(refusal(form, { ...good, amount_cents: 501 }).message, "The amount cannot be more than 500.");
  assert.equal(refusal(form, { ...good, amount_cents: 1.5 }).message, "The amount must be a whole number.");
  assert.equal(refusal(form, { ...good, user_id: -4 }).message, "The user must be more than 0.");
  assert.equal(refusal(form, { ...good, status: "paused" }).message, "Please choose one of the listed options for the status.");
  assert.equal(refusal(form, { ...good, email: "sam@" }).message, "Please enter a valid value for the email.");
  assert.equal(refusal(form, { ...good, notes: "a<b" }).message, "Please enter a valid value for the notes.");
  assert.equal(refusal(form, { ...good, tags: ["a", "b", "c"] }).message, "The tags can have no more than 2 items.");
  assert.equal(refusal(form, { ...good, tags: ["a", "a"] }).message, "The tags list has the same item twice.");
  assert.equal(refusal(form, { ...good, price: 1.234 }).message, "The price can have no more than 2 decimal places.");
});

test("a field the form does not have is refused by name", () => {
  assert.deepEqual(refusal(form, { ...good, extra: 1 }), { status: 400, message: "The extra field is not accepted here.", field: "extra", passed: false });
  /* Read by a developer, so the key stays exactly as it was sent. */
  assert.equal(refusal(form, { ...good, host_id: 5 }).message, "The host_id field is not accepted here.");
});

test("a good form passes", () => {
  assert.equal(refusal(form, good).passed, true);
});

/**
 * Lists every validator file of the admin API (the app's own copied calendar code is not the admin's).
 *
 * @param {string} dir - The folder to walk.
 * @returns {string[]} The validator files' paths.
 */
function validators(dir) {
  return fs.readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) return name === "app" ? [] : validators(full);
    return /validator\.js$/.test(name) ? [full] : [];
  });
}

test("no rule of any admin validator can reach the screen in the library's own wording", () => {
  const probes = ["", "   ", {}, [], -1, 1e15, 1.5, "x<y", "a".repeat(70000), null, true];
  const raw = [];
  let schemas = 0;
  const visit = (file, name, value, depth) => {
    if (Joi.isSchema(value)) {
      const described = value.describe();
      if (described.type !== "object" || !described.keys) return;
      schemas += 1;
      const check = (details) => {
        for (const detail of details || []) {
          const said = plainWords(detail);
          /* A field the form does not have keeps its exact key (a developer reads that one). */
          const technical = /unknown$/.test(detail.type) ? /"|\bundefined\b|\[object/ : /["_]|\bundefined\b|\[object/;
          if (technical.test(said) || !/[.?]$/.test(said)) raw.push(`${path.basename(file)} ${name} ${detail.path.join(".")} ${detail.type}: ${said}`);
        }
      };
      check(value.validate({}, { abortEarly: false }).error?.details);
      for (const key of Object.keys(described.keys)) for (const probe of probes) check((value.validate({ [key]: probe }, { abortEarly: false }).error?.details || []).filter((detail) => detail.path[0] === key && /^"/.test(detail.message)));
    } else if (value && typeof value === "object" && depth < 2) {
      for (const [key, inner] of Object.entries(value)) visit(file, name ? `${name}.${key}` : key, inner, depth + 1);
    }
  };
  for (const file of validators(path.join(__dirname, "..", "src", "modules"))) visit(file, "", require(file), 0);
  assert.ok(schemas > 100, `only ${schemas} rules were read`);
  assert.deepEqual(raw.slice(0, 15), []);
});
