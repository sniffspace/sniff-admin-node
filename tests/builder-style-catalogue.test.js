const { test } = require("node:test");
const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const path = require("node:path");
const request = require("supertest");
const app = require("../src/bootstrap/app");
const session = require("../src/modules/auth/auth.session");
const { checkBlocks } = require("../src/modules/builder/builder.blocks");

// The customer app and admin can be checked out together or in separate projects.
const renderer = [
  path.resolve(__dirname, "../../sniff-react/lib/builder/tokens.ts"),
  path.resolve(__dirname, "../../../sniffspace-stage/sniff-react/lib/builder/tokens.ts"),
].find(existsSync);

/**
 * Checks a section with the supplied appearance in the requested editing mode.
 *
 * @param {object} style - Appearance for this section.
 * @param {string} mode - Draft or publication validation.
 * @returns {object} The block check result.
 */
function checkStyle(style, mode) {
  return checkBlocks({ sections: [{ id: "first", type: "section", v: 1, style, blocks: [] }] }, { mode });
}

test("the appearance panel receives the style catalogue with builder view permission", async (t) => {
  const url = "/api/builder/styles";
  t.mock.method(session, "resolveSession", async (token) => ({
    ok: true, admin: { id: 1, permissions: token === "viewer" ? ["builder.view"] : [] },
  }));

  await request(app).get(url).expect(401);
  await request(app).get(url).set("Authorization", "Bearer restricted").expect(403);
  const { body } = await request(app).get(url).set("Authorization", "Bearer viewer").expect(200);
  assert.equal(body.success, "1");
  assert.equal(body.type, "builder_styles");
  assert.deepEqual(body.data.align, ["left", "centre", "right"]);
  assert.deepEqual(body.data.font_style,["normal","italic"]);
  assert.equal(Object.keys(body.data).length, 17);
  for (const [setting, names] of Object.entries(body.data)) {
    assert.ok(names.length > 0, setting);
    for (const name of names) {
      assert.deepEqual(checkStyle({ [setting]: name }, "publish").errors, [], name);
    }
  }
});

test("the editor offers every selectable visitor style under the matching setting", {
  skip: renderer ? false : "The visitor app checkout is required for catalogue parity.",
}, () => {
  const { STYLE_TOKENS } = require(renderer);
  const expected = { ...STYLE_TOKENS, align: STYLE_TOKENS.align.filter((value) => value !== "center") };
  assert.deepEqual(require("../src/modules/builder/builder.styles"), expected);
});

test("a style has to belong to its setting on each selected device", () => {
  for (const mode of ["draft", "publish"]) {
    for (const value of ["surface.card", "text.unknown", { phone: "text.primary", tablet: "space.lg" }]) {
      const result = checkStyle({ colour: value }, mode);
      assert.equal(result.ok, false, JSON.stringify(value));
      assert.equal(result.errors[0].code, "bad_style");
      assert.equal(result.errors[0].path, "sections[0].style.colour");
    }
    const style = { colour: { phone: "text.primary", tablet: "text.secondary", desktop: "text.inverse" } };
    assert.deepEqual(checkStyle(style, mode).content.sections[0].style, style);
    assert.deepEqual(checkStyle({ align: "center" }, mode).errors, [], "stored alignment alias still renders");
  }
});
