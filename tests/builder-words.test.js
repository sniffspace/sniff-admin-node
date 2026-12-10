// Page builder P2.3c (owner's go, 9 December 2026): the check for a screen's words (kind 'screen_words',
// content type 'words'). sniff-node serves only each managed word's text that the screen's file has, and
// only when it is plain (sniff-node/src/services/screenWords.service.js, the same limits); this check
// tells the admin at the moment of saving, so nothing is stored that the app would quietly not show.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { checkWords, MAX_WORDS, MAX_WORD_LENGTH } = require("../src/modules/builder/builder.words");

const words = (map) => ({ managed_content: { text: Object.fromEntries(Object.entries(map).map(([key, value]) => [key, { enabled: true, value }])) } });
const codes = (checked) => checked.errors.map((error) => `${error.path} ${error.code}`);

test("P2.3c: a screen's words in the stored shape pass, in a draft and at publish", () => {
  const screen = {
    screen: "booking_detail",
    sections: [{ id: "page_header_section", type: "page_header", data: { title: "View Booking Details" } }],
    managed_content: { text: { reschedule_title: { enabled: true, value: "Reschedule booking" }, calendar_account_ios: { enabled: true, value: "Go to Apps > Calendar" } }, sections: { reschedule: { enabled: true } } },
    seo: { title: "Booking details" },
  };
  for (const mode of ["draft", "publish"]) assert.deepEqual(checkWords(screen, { mode }), { ok: true, errors: [], more: false }, mode);
});

test("P2.3c: a draft may hold no words yet, or an empty one; publishing needs words and refuses an empty one", () => {
  for (const content of [{}, { managed_content: {} }, words({ reschedule_title: "" })]) assert.equal(checkWords(content, { mode: "draft" }).ok, true, JSON.stringify(content));
  assert.deepEqual(codes(checkWords({}, { mode: "publish" })), ["managed_content required"]);
  assert.deepEqual(codes(checkWords({ managed_content: {} }, { mode: "publish" })), ["managed_content.text required"]);
  assert.deepEqual(codes(checkWords(words({ reschedule_title: "   " }), { mode: "publish" })), ["managed_content.text.reschedule_title.value required"]);
});

test("P2.3c: each word is plain text: no tag, no control character, at most 2,000 characters", () => {
  const checked = checkWords(
    words({
      tagged: "<b>Bold</b>",
      comment: "<!-- note -->",
      closing: "</p>",
      bell: "Ring\u0007the bell",
      long: "x".repeat(MAX_WORD_LENGTH + 1),
      longest: "y".repeat(MAX_WORD_LENGTH),
      brackets: "Name cannot contain the < or > characters",
      lines: "Line one\nLine two\tand a tab",
    }),
  );
  assert.deepEqual(codes(checked), [
    "managed_content.text.tagged.value not_plain",
    "managed_content.text.comment.value not_plain",
    "managed_content.text.closing.value not_plain",
    "managed_content.text.bell.value not_plain",
    "managed_content.text.long.value too_long",
  ]);
  assert.equal(checked.ok, false);
  assert.equal(checked.errors[4].message, "This text can be up to 2,000 characters.");
  assert.equal(checked.errors[0].message, "This text can't contain HTML tags.");
  const notText = checkWords({ managed_content: { text: { count: { enabled: true, value: 42 } } } });
  assert.deepEqual(codes(notText), ["managed_content.text.count.value wrong_type"]);
});

test("P2.3c: a word's name, its fields and its switch are checked; a name that could reach a prototype is refused", () => {
  const stored = JSON.parse('{"managed_content":{"text":{"__proto__":{"enabled":true,"value":"x"},"bad key":{"enabled":true,"value":"x"},"extra":{"enabled":true,"value":"x","colour":"red"},"switch":{"enabled":"yes","value":"x"},"loose":"x","fine":{"value":"Kept"}}}}');
  assert.deepEqual(codes(checkWords(stored)), [
    "managed_content.text.__proto__ bad_key",
    "managed_content.text.bad key bad_key",
    "managed_content.text.extra.colour unknown_field",
    "managed_content.text.switch.enabled wrong_type",
    "managed_content.text.loose wrong_type",
  ]);
  assert.deepEqual(codes(checkWords({ managed_content: [] })), ["managed_content wrong_type"]);
  assert.deepEqual(codes(checkWords({ managed_content: { text: "words" } })), ["managed_content.text wrong_type"]);
  assert.equal({}.value, undefined);
});

test("P2.3c: a screen holds at most 1,000 words, and at most 50 problems are listed", () => {
  assert.deepEqual([MAX_WORDS, MAX_WORD_LENGTH], [1000, 2000]);
  const many = Object.fromEntries(Array.from({ length: MAX_WORDS + 1 }, (_, i) => [`w${i}`, "Words"]));
  assert.deepEqual(codes(checkWords(words(many))), ["managed_content.text too_many"]);
  const bad = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`w${i}`, "<b>x</b>"]));
  const checked = checkWords(words(bad));
  assert.deepEqual([checked.ok, checked.errors.length, checked.more], [false, 50, true]);
});
