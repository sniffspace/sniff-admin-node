const { test } = require("node:test");
const assert = require("node:assert/strict");
const { editorBlocks, checkBlocks } = require("../src/modules/builder/builder.blocks");

/**
 * Checks a video inside a section, as submitted by the editor.
 *
 * @param {object} props - Video settings.
 * @param {string} mode - Publication or draft.
 * @returns {object} Validation result.
 */
function check(props, mode = "publish") {
  return checkBlocks({ sections: [{ id: "row", type: "section", v: 1, blocks: [
    { id: "player", type: "video", v: 1, props: { title: "Tour", ...props } },
  ] }] }, { mode, mediaOrigins: ["https://media.test"] });
}

test("the block picker advertises a versioned video, never arbitrary embeds", () => {
  assert.deepEqual(editorBlocks.video?.versions, [1]);
  assert.equal(editorBlocks.embed, undefined);
  assert.equal(editorBlocks.form, undefined);
});

test("an unfinished draft cannot publish a title without its video", () => {
  for (const source of ["youtube", "vimeo", "storage"]) {
    assert.equal(check({ source }, "draft").ok, true);
    assert.equal(check({ source }).ok, false);
  }
});

test("a video has one source and a correctly formed ID or approved file", () => {
  const src = "https://media.test/tour.webm";
  for (const props of [
    { source: "youtube", video_id: "Ab0_d987-6T" },
    { source: "vimeo", video_id: "1234567890" },
    { source: "storage", src },
  ]) assert.equal(check(props).ok, true);
  for (const props of [
    { source: "youtube", video_id: "a".repeat(10) },
    { source: "youtube", video_id: "b".repeat(12) },
    { source: "youtube", video_id: "Ab0_d987-6T", src },
    { source: "vimeo", video_id: "abc" },
    { source: "vimeo", video_id: "123456", src },
    { source: "storage", video_id: "Ab0_d987-6T", src },
    { source: "storage", src: "https://elsewhere.test/tour.mp4" },
    { source: "storage", src: "https://media.test/tour.htm" },
  ]) for (const mode of ["draft", "publish"]) assert.equal(check(props, mode).ok, false, JSON.stringify(props));
  assert.equal(check({ source: "storage", src, title: "   " }).ok, false);
  for (const size of [149, 150, 151]) assert.equal(check({ source: "storage", src, title: "x".repeat(size) }).ok, size <= 150);
});
