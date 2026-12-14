const assert = require("node:assert/strict");
const test = require("node:test");
const { inventory, check } = require("../src/modules/pages/pages.content");
const { draft } = require("../src/modules/pages/pages.validator");

test("editable cards accept any count within the existing draft byte allowance", () => {
  const path = "sections/value_section/data/cards";
  const source = { sections: [{ id: "value_section", type: "value_cards_section", data: { cards: [{ title: "Vision", body: "Our vision." }] } }] };
  const field = inventory(source).sections[0].fields.find(item => item.path === path);
  assert.equal(field.max, null);
  for (const count of [0, 23, 24, 25, 1001]) {
    const value = Array.from({ length: count }, (_, index) => ({ ...field.value[0], title: "Card " + index }));
    assert.equal(draft.validate({ draft_token: "none", edits: [{ path, value }] }).error, undefined);
    assert.deepEqual(check(source, [{ path, value }], { pictureExists: () => false }).errors, {});
  }
});
