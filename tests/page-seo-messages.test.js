const assert = require("node:assert/strict");
const test = require("node:test");
const seo = require("../src/modules/pages/pages.seo");
const { validate } = require("../src/middlewares/validate.middleware");

const fields = { title: "Community gardens", description: "Find a local garden", canonical: "/gardens", og_title: "", og_description: "", og_image: "", twitter_title: "", twitter_description: "" };

/**
 * Sends one SEO form through the route's own check, the way the admin screen does.
 *
 * @param {object} changed - The fields that differ from a good form.
 * @returns {object} The refusal the screen receives: status, message and the field it names.
 */
function refusal(changed) {
  const answer = {};
  const res = { status(code) { answer.status = code; return this; }, json(body) { answer.body = body; return this; } };
  validate(seo.body)({ body: { token: "none", fields: { ...fields, ...changed } } }, res, () => { answer.passed = true; });
  return { status: answer.status, message: answer.body?.message, field: answer.body?.data?.field, passed: answer.passed };
}

test("a wrong canonical address is refused in plain words, at its own field", () => {
  for (const canonical of ["walks/quiet-park", "http://example.test/walks", "//unrelated.test"]) {
    const answer = refusal({ canonical });
    assert.equal(answer.status, 400, canonical);
    assert.equal(answer.field, "fields.canonical");
    assert.equal(answer.message, "Enter the canonical address as a site path starting with /, or a full link starting with https://.");
  }
});

test("a wrong sharing picture address is refused in plain words, at its own field", () => {
  const answer = refusal({ og_image: "javascript:alert(1)" });
  assert.equal(answer.field, "fields.og_image");
  assert.equal(answer.message, "Enter the sharing picture as a site path starting with /, or a full link starting with https://.");
});

test("angle brackets and overlong text are refused by the name the screen shows", () => {
  assert.equal(refusal({ title: "Parks <b>" }).message, "Page title cannot include < or >.");
  assert.equal(refusal({ twitter_description: "a > b" }).message, "X card description cannot include < or >.");
  assert.equal(refusal({ description: "a".repeat(501) }).message, "Search description can have up to 500 characters.");
  assert.equal(refusal({ og_title: "a".repeat(256) }).message, "Sharing title can have up to 255 characters.");
});

test("no SEO refusal shows a code name or a pattern to the admin", () => {
  const bad = { tooLong: (key) => "/" + "a".repeat(seo.limits[key]), markup: () => "/a<b>", address: () => "not an address", number: () => 7 };
  for (const key of Object.keys(seo.limits)) {
    for (const [kind, make] of Object.entries(bad)) {
      const answer = refusal({ [key]: make(key) });
      if (answer.passed) continue;
      assert.doesNotMatch(answer.message, /fields\.|pattern|"|\/\^|\bog_|twitter_/, key + " " + kind + ": " + answer.message);
      assert.equal(answer.field, "fields." + key);
    }
  }
});

test("a good form still passes, and a stored site-relative picture is still accepted", () => {
  assert.equal(refusal({}).passed, true);
  assert.equal(refusal({ og_image: "pages/social/card.webp", canonical: "https://example.test/gardens" }).passed, true);
  assert.equal(refusal({ canonical: "", og_image: "" }).passed, true);
});
