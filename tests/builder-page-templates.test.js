const { test } = require("node:test");
const assert = require("node:assert/strict");
const { checkBlocks, editorBlocks } = require("../src/modules/builder/builder.blocks");
const { prepareContent } = require("../src/modules/builder/builder.content");
const { isAppRoute } = require("../src/modules/builder/builder.address");
const { catalogue } = require("../src/modules/builder/builder.templates");

/* Design 7.6: the 13 page templates, by their general names. */
const NAMES = {
  page_blank: "Blank page",
  page_content: "Content page",
  page_legal: "Legal page",
  page_landing: "Landing page",
  page_steps: "Step-by-step page",
  page_questions: "Questions page",
  page_contact: "Contact page",
  page_news: "News page",
  page_article: "Article page",
  page_location: "Location page",
  page_download: "Download page",
  page_thank_you: "Thank-you page",
  page_home: "Home page",
};
const pages = () => catalogue.filter((item) => item.category === "Page templates");
const flat = (nodes) => nodes.flatMap((node) => [node, ...flat(node.blocks ?? [])]);
const blocksOf = (key) => flat(pages().find((item) => item.key === key).sections);
const typesOf = (key) => blocksOf(key).map((node) => node.type);

test("the Design library offers the 13 page templates after the section layouts", () => {
  assert.deepEqual(Object.fromEntries(pages().map((item) => [item.key, item.name])), NAMES);
  assert.ok(pages().every((item) => item.description.length > 10));
  const first = catalogue.findIndex((item) => item.category === "Page templates");
  assert.ok(first > 0 && catalogue.slice(first).every((item) => item.category === "Page templates"));
  assert.equal(new Set(catalogue.map((item) => item.key)).size, catalogue.length);
});

test("every page template can be saved and published as it stands, with blocks the app draws", () => {
  for (const item of pages()) {
    const checked = checkBlocks({ sections: item.sections }, { mode: "publish" });
    assert.equal(checked.ok, true, `${item.key}: ${JSON.stringify(checked.errors)}`);
    assert.equal(prepareContent({ sections: item.sections }).ok, true, item.key);
    for (const node of flat(item.sections)) assert.ok(Object.hasOwn(editorBlocks, node.type), `${item.key}: ${node.type}`);
  }
});

test("a template starts with a sound heading order and one panel for each question", () => {
  for (const item of pages()) {
    const levels = flat(item.sections).filter((node) => node.type === "heading").map((node) => node.props.level);
    assert.equal(levels.filter((level) => level === 1).length, item.key === "page_blank" ? 0 : 1, item.key);
    levels.forEach((level, i) => assert.ok(level <= (levels[i - 1] ?? 0) + 1, `${item.key}: level ${level}`));
    for (const node of flat(item.sections).filter((block) => block.type === "accordion")) assert.equal(node.props.labels.length, node.blocks.length, item.key);
  }
});

test("a template links only to screens the site has, in Australian English", () => {
  for (const item of pages()) {
    for (const node of flat(item.sections)) {
      const href = node.props?.href;
      if (href) assert.ok(isAppRoute(href.split("/")[1]), `${item.key}: ${href}`);
    }
    assert.doesNotMatch(JSON.stringify(item.sections), /\b(?:color|favorite|neighbor\w*|center|organi[z]\w*|recogni[z]\w*|program[m]e)\b/i, item.key);
  }
});

test("each template gives what its name says", () => {
  for (const [key, type] of [["page_legal", "rich_text"], ["page_landing", "quote"], ["page_steps", "list"], ["page_steps", "accordion"], ["page_questions", "accordion"], ["page_news", "news_list"], ["page_article", "picture"], ["page_location", "home_feed"], ["page_download", "button"], ["page_thank_you", "button"]]) {
    assert.ok(typesOf(key).includes(type), `${key} has no ${type}`);
  }
  assert.deepEqual(blocksOf("page_home").filter((node) => node.type === "home_feed").map((node) => node.props.source), ["Latest spaces", "Activities", "Statistics", "Locations", "Testimonials", "FAQs"]);
  assert.equal(typesOf("page_contact").includes("form"), false, "the owner dropped the contact form");
});
