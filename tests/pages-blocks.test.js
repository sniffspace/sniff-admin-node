// Page manager - a legal text as blocks the builder adds, removes, moves and changes (owner, 8 Dec
// 2026: "pura content sab kuch change kar sakte hai ab"). A text is stored whole: cleaned HTML for an
// app that reads HTML, and plain words in today's shape (**bold**, links beside the words) for every
// other app, so an installed app shows a changed text exactly as it shows the file's own.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const blocks = require("../src/modules/pages/pages.blocks");
const pageHtml = require("../src/modules/pages/pages.html");

const BASE = "sections/article_section/data/blocks";
const FILE = () => [
  { type: "paragraph", text: "**Last Updated: November 2026**" },
  { type: "heading", text: "1. About Sniffspace" },
  { type: "paragraph", text: "Contact Sniffspace Support at {{SUPPORT_EMAIL}} or read our FAQ.", links: [{ text: "{{SUPPORT_EMAIL}}", url: "mailto:{{SUPPORT_EMAIL}}" }, { text: "FAQ", url: "/faq" }] },
  { type: "bullets", items: ["The Sniffspace Terms of Service;", { text: "Email us at {{SUPPORT_EMAIL}}.", links: [{ text: "{{SUPPORT_EMAIL}}", url: "mailto:{{SUPPORT_EMAIL}}" }] }] },
  { type: "ordered_list", bold_prefix_until_colon: true, items: ["Sign in: Sign in to the account.", "Open Delete Account: Go to My Account."] },
  { type: "bullets", items: [{ text: "Refunds for a gift card booking:", children: ["go back to the card;", "never to cash."] }] },
];
const ok = (entries) => {
  const result = blocks.checkBlocks(entries, BASE);
  assert.deepEqual(result.errors, {}, "no problems expected");
  return result;
};

test("editorBlocks: the file's text as the builder shows it, bold, links and bold prefixes included", () => {
  const editor = blocks.editorBlocks(FILE());
  assert.deepEqual(editor[0], { type: "paragraph", html: "<p><strong>Last Updated: November 2026</strong></p>" });
  assert.deepEqual(editor[1], { type: "heading", text: "1. About Sniffspace" });
  assert.equal(editor[2].html, '<p>Contact Sniffspace Support at <a href="mailto:{{SUPPORT_EMAIL}}">{{SUPPORT_EMAIL}}</a> or read our <a href="/faq">FAQ</a>.</p>');
  assert.deepEqual(editor[3], { type: "bullets", items: [{ html: "<p>The Sniffspace Terms of Service;</p>", children: [] }, { html: '<p>Email us at <a href="mailto:{{SUPPORT_EMAIL}}">{{SUPPORT_EMAIL}}</a>.</p>', children: [] }] });
  assert.equal(editor[4].type, "ordered_list");
  assert.equal(editor[4].items[0].html, "<p><strong>Sign in:</strong> Sign in to the account.</p>");
  assert.deepEqual(editor[5].items[0].children, ["<p>go back to the card;</p>", "<p>never to cash.</p>"]);
});

test("checkBlocks: plain words for older apps keep bold as **, links beside their words, and a bold prefix as **", () => {
  const { value, text } = ok(blocks.editorBlocks(FILE()));
  assert.deepEqual(text[0], { type: "paragraph", text: "**Last Updated: November 2026**" });
  assert.deepEqual(text[1], { type: "heading", text: "1. About Sniffspace" });
  assert.deepEqual(text[2], { type: "paragraph", text: "Contact Sniffspace Support at {{SUPPORT_EMAIL}} or read our FAQ.", links: [{ text: "{{SUPPORT_EMAIL}}", url: "mailto:{{SUPPORT_EMAIL}}" }, { text: "FAQ", url: "/faq" }] });
  assert.deepEqual(text[3], { type: "bullets", items: ["The Sniffspace Terms of Service;", { text: "Email us at {{SUPPORT_EMAIL}}.", links: [{ text: "{{SUPPORT_EMAIL}}", url: "mailto:{{SUPPORT_EMAIL}}" }] }] });
  assert.deepEqual(text[4], { type: "ordered_list", items: ["**Sign in:** Sign in to the account.", "**Open Delete Account:** Go to My Account."] });
  assert.equal("bold_prefix_until_colon" in text[4], false, "never written: the app reads ** in points");
  assert.deepEqual(text[5], { type: "bullets", items: [{ text: "Refunds for a gift card booking:", children: ["go back to the card;", "never to cash."] }] });
  // The HTML shape for an app that reads HTML: the same blocks, words as cleaned HTML.
  assert.deepEqual(value[1], { type: "heading", text: "1. About Sniffspace" });
  assert.equal(value[2].text, '<p>Contact Sniffspace Support at <a href="mailto:{{SUPPORT_EMAIL}}">{{SUPPORT_EMAIL}}</a> or read our <a href="/faq">FAQ</a>.</p>');
  assert.deepEqual(value[5].items[0], { text: "<p>Refunds for a gift card booking:</p>", children: ["<p>go back to the card;</p>", "<p>never to cash.</p>"] });
  assert.deepEqual(blocks.editorBlocksFromApp(value), blocks.editorBlocks(FILE()), "a stored text opens in the builder exactly as saved");
});

test("checkBlocks: a link inside bold words loses the stars, so an older app never shows them", () => {
  const { text } = ok([{ type: "paragraph", html: '<p><strong>Read the <a href="/faq">FAQ</a> first.</strong> Then book.</p>' }]);
  assert.deepEqual(text[0], { type: "paragraph", text: "Read the FAQ first. Then book.", links: [{ text: "FAQ", url: "/faq" }] });
});

test("checkBlocks: pasted HTML is cleaned and the admin is told; nothing that runs survives", () => {
  const result = blocks.checkBlocks([{ type: "paragraph", html: '<p style="color:red" onclick="x()">Hi <script>alert(1)</script><img src=x onerror=y><a href="javascript:z">there</a></p>' }], BASE);
  assert.deepEqual(result.errors, {});
  assert.equal(result.cleaned, true);
  assert.equal(result.value[0].text, "<p>Hi there</p>");
  assert.deepEqual(result.text[0], { type: "paragraph", text: "Hi there" });
});

test("checkBlocks: limits - blocks 1000 / 1001, heading 300 / 301, points 100 / 101, sub-points 30 / 31", () => {
  const para = { type: "paragraph", html: "<p>Words.</p>" };
  assert.deepEqual(blocks.checkBlocks(Array(1000).fill(para), BASE).errors, {});
  assert.equal(blocks.checkBlocks(Array(1001).fill(para), BASE).errors[BASE], "A text can have up to 1,000 blocks.");
  assert.deepEqual(blocks.checkBlocks([{ type: "heading", text: "H".repeat(300) }], BASE).errors, {});
  assert.equal(blocks.checkBlocks([{ type: "heading", text: "H".repeat(301) }], BASE).errors[`${BASE}/0`], "A heading can be up to 300 characters.");
  const point = { html: "<p>A point.</p>", children: [] };
  assert.deepEqual(blocks.checkBlocks([{ type: "bullets", items: Array(100).fill(point) }], BASE).errors, {});
  assert.equal(blocks.checkBlocks([{ type: "bullets", items: Array(101).fill(point) }], BASE).errors[`${BASE}/0`], "A list can have up to 100 points.");
  assert.deepEqual(blocks.checkBlocks([{ type: "bullets", items: [{ html: "<p>P</p>", children: Array(30).fill("<p>s</p>") }] }], BASE).errors, {});
  assert.equal(blocks.checkBlocks([{ type: "bullets", items: [{ html: "<p>P</p>", children: Array(31).fill("<p>s</p>") }] }], BASE).errors[`${BASE}/0/items/0`], "A point can have up to 30 sub-points.");
});

test("checkBlocks: an empty text, block, point or sub-point is refused where it is, with words saying what to do", () => {
  assert.equal(blocks.checkBlocks([], BASE).errors[BASE], "Keep at least one block in the text. To hide the text, switch its section off instead.");
  assert.equal(blocks.checkBlocks("nope", BASE).errors[BASE], "Keep at least one block in the text. To hide the text, switch its section off instead.");
  const errors = blocks.checkBlocks(
    [
      { type: "heading", text: "  " },
      { type: "paragraph", html: "<p>&nbsp;</p>" },
      { type: "bullets", items: [] },
      { type: "ordered_list", items: [{ html: "<p></p>", children: ["<p>ok</p>", ""] }] },
      { type: "table", html: "<p>x</p>" },
      { type: "heading", text: "Two\nlines" },
      { type: "heading", text: "Use <b>" },
    ],
    BASE
  ).errors;
  assert.deepEqual(errors, {
    [`${BASE}/0`]: "Please enter the heading, or delete the block.",
    [`${BASE}/1`]: "Please enter the paragraph, or delete the block.",
    [`${BASE}/2`]: "Keep at least one point in the list, or delete the list.",
    [`${BASE}/3/items/0`]: "Please enter the point, or delete it.",
    [`${BASE}/3/items/0/children/1`]: "Please enter the sub-point, or delete it.",
    [`${BASE}/4`]: "This block can't be used here. Choose a heading, a paragraph, a bullet list or a numbered list.",
    [`${BASE}/5`]: "A heading must stay on one line.",
    [`${BASE}/6`]: "A heading can't contain < or >.",
  });
});

test("checkBlocks: a {{SETTING}} must be one the site fills in, in words and in a link's address", () => {
  const errors = blocks.checkBlocks(
    [
      { type: "paragraph", html: "<p>Email {{SUPPORT_MAIL}}.</p>" },
      { type: "paragraph", html: '<p>Email <a href="mailto:{{OWNER}}">us</a>.</p>' },
      { type: "heading", text: "Help {{FAQ_URL}}" },
    ],
    BASE
  ).errors;
  assert.match(errors[`${BASE}/0`], /\{\{SUPPORT_MAIL\}\}, which isn't one of the site's settings/);
  assert.match(errors[`${BASE}/1`], /\{\{OWNER\}\}, which isn't one of the site's settings/);
  assert.equal(errors[`${BASE}/2`], undefined);
});

test("checkBlocks: a block with something unexpected in it is read only for what it may hold", () => {
  const { value, text } = ok([{ type: "heading", text: "Title", links: [{ text: "x", url: "javascript:x" }], extra: 1 }, { type: "bullets", items: [{ html: "<p>One</p>", children: [], evil: "<script>" }] }]);
  assert.deepEqual(value, [{ type: "heading", text: "Title" }, { type: "bullets", items: ["<p>One</p>"] }]);
  assert.deepEqual(text, [{ type: "heading", text: "Title" }, { type: "bullets", items: ["One"] }]);
});

test("linkedText: plain words and the links found in them, in order", () => {
  assert.deepEqual(pageHtml.linkedText('<p>Go to <a href="https://a.test/x">A</a> and <a href="tel:+61400000000">call</a>.</p>', { bold: true }), {
    text: "Go to A and call.",
    links: [{ text: "A", url: "https://a.test/x" }, { text: "call", url: "tel:+61400000000" }],
  });
});
