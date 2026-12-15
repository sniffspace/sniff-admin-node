const assert = require("node:assert/strict");
const test = require("node:test");
const { checkBlocks, editorBlocks } = require("../src/modules/builder/builder.blocks");

/**
 * Validates a portable live section without a database or network connection.
 * @param {object} props - Fields supplied by the editor.
 * @returns {boolean} Whether these fields can be published.
 */
function allowed(props) {
  return checkBlocks({ sections: [{ id: "outer", type: "section", v: 1,
    blocks: [{ id: "live", type: "home_feed", v: 1, props }] }] }, { mode: "publish" }).ok;
}

test("templates accept only the supported public collections and editable wording", () => {
  for (const source of ["Latest spaces", "Locations", "Activities", "Statistics", "Testimonials", "FAQs"]) {
    assert.equal(allowed({ source, title: "What's new?" }), true, source);
  }
  assert.deepEqual(editorBlocks.home_feed.versions, [1]);
  for (const source of [null, "", "unknown", "https://example.test/", "constructor", ["Locations"]]) {
    assert.equal(allowed({ source }), false);
  }
  assert.equal(allowed({ source: "Locations", items: [{ value: 900 }] }), false);
  assert.equal(allowed({ source: "Activities", title: "<script>" }), false);
  for (const [key, max] of Object.entries({ title: 300, cta_label: 80, guest_label: 80, host_label: 80, subtitle: 300 })) {
    for (const n of [max - 1, max, max + 1]) {
      assert.equal(allowed({ source: "Testimonials", [key]: "a".repeat(n) }), n <= max, key + " " + n);
    }
  }
});
