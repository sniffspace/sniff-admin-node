// Page manager - whole lists an admin changes in the builder (owner, 8 Dec 2026: "pura content
// change karna hai naa ki title only"): cards, rows, steps, team members, paragraph lists and legal
// texts. A list is offered as ONE field and stored as one change; nothing inside it is a field of its
// own any more, so adding, copying, deleting or moving an entry never shifts another change.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const content = require("../src/modules/pages/pages.content");
const lists = require("../src/modules/pages/pages.lists");

const PAGE = () => ({
  sections: [
    { id: "value_section", enabled: true, data: { title: "Our values", cards: [{ title: "Vision", body: "To create parks." }, { title: "Mission", body: "To connect dogs." }] } },
    { id: "story_rows_section", enabled: true, data: { rows: [{ title: "Myth", image: "about-myth.webp", body: ["One.", "Two."] }, { title: "Truth", image: "about-truth.webp", body: ["Three."] }] } },
    { id: "host_steps_section", enabled: true, data: { steps: [{ number: 1, title: "List", image: "s1.webp" }, { number: 2, title: "Earn", image: "s2.webp" }] } },
    { id: "benefits_cards_section", enabled: true, data: { cards: [{ icon: "income-icon", title: "Earn", body: "Money." }, { icon: "safe-icon", title: "Safe", body: "Fenced.", badge_id: 7 }] } },
    {
      id: "space_size_instructions",
      type: "instruction_steps_section",
      enabled: true,
      data: { steps: [{ title: "Open", description: "Go to maps.", image: "map1.webp", image_alt: "A map", link_label: "maps.google.com", link_url: "https://maps.google.com" }, { title: "Measure", description: "Right click.", image: "map2.webp", image_alt: "A menu" }] },
    },
    { id: "brochure_download_section", enabled: true, data: { button_label: "Download", cards: [{ title: "Why", mobile_title: "Why use", image: "b1.webp", file_type: "PDF", file_size: "0.59 MB" }], states: ["NSW", "VIC"] } },
    { id: "media_cards_section", enabled: true, data: { title: "News", items: [] } },
    { id: "intro_section", enabled: true, data: { body: ["First.", "Second."] } },
    { id: "article_section", enabled: true, data: { title: "Terms", blocks: [{ type: "heading", text: "1. About" }, { type: "paragraph", text: "Words." }] } },
  ],
});
const fieldsOf = (id) => content.inventory(PAGE()).sections.find((s) => s.id === id).fields;
const listOf = (id) => fieldsOf(id).find((f) => f.kind === "list");
const CARDS = "sections/value_section/data/cards";
const pictureExists = (name) => name === "pages/about-aaaaaaaaaaaa.webp";
const check = (wanted) => content.check(PAGE(), wanted, { pictureExists });
const card = (title, body = "<p>Words.</p>", origin = 0) => ({ origin, title, body });

test("inventory: a list is one field with its entries, and nothing inside it is a field of its own", () => {
  const cards = listOf("value_section");
  assert.deepEqual(
    { path: cards.path, kind: cards.kind, label: cards.label, entry: cards.entry, of: cards.of, fixed: cards.fixed, min: cards.min, max: cards.max },
    { path: CARDS, kind: "list", label: "Cards", entry: "Card", of: "object", fixed: false, min: 1, max: 24 }
  );
  assert.deepEqual(cards.keys.map((k) => [k.key, k.kind, k.format, k.label, k.required]), [["title", "text", "text", "Title", true], ["body", "text", "html", "Text", true]]);
  assert.deepEqual(cards.value, [{ origin: 0, title: "Vision", body: "<p>To create parks.</p>" }, { origin: 1, title: "Mission", body: "<p>To connect dogs.</p>" }]);
  assert.deepEqual(fieldsOf("value_section").map((f) => f.path), ["sections/value_section/data/title", CARDS], "the section's own title stays a field; no cards/0/title");
});

test("inventory: paragraphs inside a row, a step's number, icons, links, fixed lists and lists that are not offered", () => {
  const rows = listOf("story_rows_section");
  assert.deepEqual(rows.keys.map((k) => [k.key, k.kind]), [["title", "text"], ["image", "picture"], ["body", "paragraphs"]]);
  assert.deepEqual(rows.value[0], { origin: 0, title: "Myth", image: "about-myth.webp", body: ["<p>One.</p>", "<p>Two.</p>"] });

  const steps = listOf("host_steps_section");
  assert.deepEqual(steps.keys.map((k) => [k.key, k.kind]), [["number", "number"], ["title", "text"], ["image", "picture"]]);
  assert.equal("number" in steps.value[0], false, "the number follows the position; it is never typed");

  const benefits = listOf("benefits_cards_section");
  assert.deepEqual(benefits.keys[0], { key: "icon", kind: "icon", label: "Icon", required: true, options: ["income-icon", "safe-icon"] });
  assert.equal(benefits.keys.some((k) => k.key === "badge_id"), false, "a key the editor does not know is not offered");

  const size = listOf("space_size_instructions");
  assert.deepEqual(size.keys.map((k) => [k.key, k.kind, k.required, Boolean(k.locked)]), [
    ["title", "text", true, false],
    ["description", "text", true, false],
    ["image", "picture", true, true],
    ["image_alt", "text", true, false],
    ["link_label", "text", false, false],
    ["link_url", "link", false, false],
  ]);
  assert.equal(size.value[1].link_url, "", "a step without a link shows an empty box");

  assert.equal(listOf("brochure_download_section").fixed, true);
  assert.deepEqual(fieldsOf("brochure_download_section").map((f) => f.path), ["sections/brochure_download_section/data/button_label", "sections/brochure_download_section/data/cards"], "the states (an option list) are not offered");
  assert.deepEqual(fieldsOf("media_cards_section").map((f) => f.path), ["sections/media_cards_section/data/title"], "News Room items come from the Media module");

  const intro = listOf("intro_section");
  assert.deepEqual([intro.of, intro.label, intro.entry, intro.max, intro.value], ["text", "Paragraphs", "Paragraph", 20, ["<p>First.</p>", "<p>Second.</p>"]]);
  const article = listOf("article_section");
  assert.deepEqual([article.of, article.label, article.entry, article.max], ["block", "Text", "Block", 1000]);
  assert.deepEqual(article.value, [{ type: "heading", text: "1. About" }, { type: "paragraph", html: "<p>Words.</p>" }]);
});

test("check: the file's own list, however the builder sends it, is not a change", () => {
  const cards = listOf("value_section");
  assert.deepEqual(check([{ path: CARDS, value: cards.value }]), { errors: {}, edits: [], cleaned: [] });
  assert.deepEqual(check([{ path: "sections/article_section/data/blocks", value: listOf("article_section").value }]).edits, []);
  assert.deepEqual(check([{ path: "sections/intro_section/data/body", value: ["<p>First.</p>", "<p>Second.</p>"] }]).edits, []);
});

test("check: an added, copied, moved and changed list is stored whole, HTML for new apps and plain words for older ones", () => {
  const { errors, edits } = check([{ path: CARDS, value: [card("Mission", "<p>To <strong>connect</strong> dogs.</p>", 1), card("Vision", "<p>To create parks.</p>", 0), card("Values", "<p>Kind &amp; fair.</p>", 1)] }]);
  assert.deepEqual(errors, {});
  assert.deepEqual(edits, [
    {
      path: CARDS,
      format: "list",
      value: [{ title: "Mission", body: "<p>To <strong>connect</strong> dogs.</p>" }, { title: "Vision", body: "<p>To create parks.</p>" }, { title: "Values", body: "<p>Kind &amp; fair.</p>" }],
      text: [{ title: "Mission", body: "To connect dogs." }, { title: "Vision", body: "To create parks." }, { title: "Values", body: "Kind & fair." }],
      origins: [1, 0, 1],
      was: content.fingerprint(PAGE().sections[0].data.cards),
    },
  ]);
});

test("check: entries - none is refused, 24 fit, 25 do not; a fixed list keeps its entries in place", () => {
  assert.equal(check([{ path: CARDS, value: [] }]).errors[CARDS], "Keep at least one card. To hide the cards, switch the section off instead.");
  assert.equal(check([{ path: CARDS, value: "cards" }]).errors[CARDS], "Keep at least one card. To hide the cards, switch the section off instead.");
  assert.deepEqual(check([{ path: CARDS, value: Array.from({ length: 24 }, (_, i) => card(`Card ${i}`)) }]).errors, {});
  assert.equal(check([{ path: CARDS, value: Array.from({ length: 25 }, (_, i) => card(`Card ${i}`)) }]).errors[CARDS], "There can be up to 24 cards.");
  assert.equal(check([{ path: CARDS, value: [card("A"), "nope"] }]).errors[`${CARDS}/1`], "Card 2 can't be read. Please open the page again.");

  const BROCHURE = "sections/brochure_download_section/data/cards";
  const own = listOf("brochure_download_section").value[0];
  assert.equal(check([{ path: BROCHURE, value: [own, own] }]).errors[BROCHURE], "The cards here can't be added, removed or moved without an app release. Their words and pictures can be changed.");
  const changed = check([{ path: BROCHURE, value: [{ ...own, title: "Why Sniffspace" }] }]);
  assert.deepEqual([changed.errors, changed.edits[0].text[0].title], [{}, "Why Sniffspace"]);
});

test("check: each word of an entry is checked where it is - missing, too long, a tag, a line break", () => {
  const { errors } = check([{ path: CARDS, value: [card("  "), card("T".repeat(81)), card("A <b>"), card("Two\nlines"), { origin: 0, title: "No text", body: "<p>&nbsp;</p>" }, { origin: 0, title: "Eighty", body: "<p>ok</p>" }] }]);
  assert.deepEqual(errors, {
    [`${CARDS}/0/title`]: "Please enter the title, or delete the card.",
    [`${CARDS}/1/title`]: "Title can be up to 80 characters.",
    [`${CARDS}/2/title`]: "Title can't contain < or >.",
    [`${CARDS}/3/title`]: "Title must stay on one line.",
    [`${CARDS}/4/body`]: "Please enter the text, or delete the card.",
  });
  assert.deepEqual(check([{ path: CARDS, value: [card("T".repeat(80))] }]).errors, {}, "80 characters fit");
});

test("check: pictures, icons and link addresses of an entry", () => {
  const ROWS = "sections/story_rows_section/data/rows";
  const row = (image) => ({ origin: 0, title: "Myth", image, body: ["<p>One.</p>"] });
  assert.deepEqual(check([{ path: ROWS, value: [row("about-truth.webp"), row("pages/about-aaaaaaaaaaaa.webp")] }]).errors, {}, "another entry's picture, or one uploaded here");
  assert.equal(check([{ path: ROWS, value: [row("pages/about-bbbbbbbbbbbb.webp")] }]).errors[`${ROWS}/0/image`], "That picture was not uploaded here. Please upload it again.");
  assert.equal(check([{ path: ROWS, value: [row("../secret.png")] }]).errors[`${ROWS}/0/image`], "That picture was not uploaded here. Please upload it again.");

  const BENEFITS = "sections/benefits_cards_section/data/cards";
  const benefit = (icon, origin = 1) => ({ origin, icon, title: "Safe", body: "<p>Fenced.</p>" });
  const good = check([{ path: BENEFITS, value: [benefit("income-icon")] }]);
  assert.deepEqual(good.errors, {});
  assert.deepEqual(good.edits[0].text, [{ icon: "income-icon", title: "Safe", body: "Fenced.", badge_id: 7 }], "what the editor does not know is kept from the entry it came from");
  assert.equal(check([{ path: BENEFITS, value: [benefit("rocket-icon")] }]).errors[`${BENEFITS}/0/icon`], "Choose one of the icons this list already uses.");

  const SIZE = "sections/space_size_instructions/data/steps";
  const step = (link_url, extra = {}) => ({ origin: 0, title: "Open", description: "<p>Go to maps.</p>", image: "map1.webp", image_alt: "A map", link_label: "Maps", link_url, ...extra });
  for (const address of ["https://maps.google.com/x?y=1", "http://a.test", "mailto:{{SUPPORT_EMAIL}}", "tel:+61400000000", "/faq", ""]) assert.deepEqual(check([{ path: SIZE, value: [step(address)] }]).errors, {}, address);
  for (const address of ["javascript:alert(1)", "//evil.test", "maps.google.com", "https://a b.test", "data:text/html,x"]) {
    assert.equal(check([{ path: SIZE, value: [step(address)] }]).errors[`${SIZE}/0/link_url`], "A link address must start with https://, http://, mailto:, tel: or / (a page of this site).", address);
  }
  assert.equal(check([{ path: SIZE, value: [step(`https://a.test/${"x".repeat(490)}`)] }]).errors[`${SIZE}/0/link_url`], "A link address can be up to 500 characters.");
  assert.match(check([{ path: SIZE, value: [step("mailto:{{OWNER}}")] }]).errors[`${SIZE}/0/link_url`], /\{\{OWNER\}\}, which isn't one of the site's settings/);
  assert.equal(check([{ path: SIZE, value: [step("/faq", { image: "pages/about-aaaaaaaaaaaa.webp" })] }]).errors[`${SIZE}/0/image`], "This picture can't be changed without an app release.");
  assert.deepEqual(check([{ path: SIZE, value: [step("/faq", { image: "map2.webp" })] }]).errors, {}, "a picture the app already sizes may be used");
  // A step whose link words and address are emptied carries neither key, as a step without a link does in the file.
  const bare = check([{ path: SIZE, value: [{ origin: 1, title: "Measure", description: "<p>Right click.</p>", image: "map2.webp", image_alt: "A menu", link_label: "", link_url: "" }] }]);
  assert.deepEqual(bare.edits[0].text, [{ title: "Measure", description: "Right click.", image: "map2.webp", image_alt: "A menu" }]);
});

test("check: a step's number follows its position; a row keeps 1 to 20 paragraphs", () => {
  const STEPS = "sections/host_steps_section/data/steps";
  const step = (title, origin) => ({ origin, number: 99, title, image: "s1.webp" });
  const { errors, edits } = check([{ path: STEPS, value: [step("Earn", 1), step("List", 0), step("Relax", 0)] }]);
  assert.deepEqual(errors, {});
  assert.deepEqual(edits[0].text.map((s) => [s.number, s.title]), [[1, "Earn"], [2, "List"], [3, "Relax"]]);

  const ROWS = "sections/story_rows_section/data/rows";
  const row = (body) => ({ origin: 0, title: "Myth", image: "about-myth.webp", body });
  assert.equal(check([{ path: ROWS, value: [row([])] }]).errors[`${ROWS}/0/body`], "Keep at least one paragraph, or delete the row.");
  assert.equal(check([{ path: ROWS, value: [row(["<p>One.</p>", "<p> </p>"])] }]).errors[`${ROWS}/0/body/1`], "Please enter the paragraph, or delete it.");
  assert.deepEqual(check([{ path: ROWS, value: [row(Array(20).fill("<p>P.</p>"))] }]).errors, {});
  assert.equal(check([{ path: ROWS, value: [row(Array(21).fill("<p>P.</p>"))] }]).errors[`${ROWS}/0/body`], "There can be up to 20 paragraphs.");
  const saved = check([{ path: ROWS, value: [row(["<p>One <em>more</em>.</p>", "<p>New.</p>", "<p>Third.</p>"])] }]).edits[0];
  assert.deepEqual([saved.value[0].body, saved.text[0].body], [["<p>One <em>more</em>.</p>", "<p>New.</p>", "<p>Third.</p>"], ["One more.", "New.", "Third."]]);
});

test("check: a paragraph list and a legal text are stored whole too", () => {
  const BODY = "sections/intro_section/data/body";
  const intro = check([{ path: BODY, value: ["<p>First.</p>", "<p>A <strong>new</strong> one.</p>"] }]);
  assert.deepEqual(intro.errors, {});
  assert.deepEqual([intro.edits[0].format, intro.edits[0].value, intro.edits[0].text], ["list", ["<p>First.</p>", "<p>A <strong>new</strong> one.</p>"], ["First.", "A new one."]]);
  assert.equal(check([{ path: BODY, value: [] }]).errors[BODY], "Keep at least one paragraph. To hide the paragraphs, switch the section off instead.");
  assert.equal(check([{ path: BODY, value: Array(21).fill("<p>P.</p>") }]).errors[BODY], "There can be up to 20 paragraphs.");
  assert.equal(check([{ path: BODY, value: ["<p>First.</p>", ""] }]).errors[`${BODY}/1`], "Please enter the paragraph, or delete it.");

  const BLOCKS = "sections/article_section/data/blocks";
  const article = check([{ path: BLOCKS, value: [{ type: "heading", text: "1. About" }, { type: "paragraph", html: "<p>Words.</p>" }, { type: "bullets", items: [{ html: '<p>See the <a href="/faq">FAQ</a>.</p>', children: [] }] }] }]);
  assert.deepEqual(article.errors, {});
  assert.deepEqual(article.edits[0].text[2], { type: "bullets", items: [{ text: "See the FAQ.", links: [{ text: "FAQ", url: "/faq" }] }] });
  assert.equal(article.edits[0].was, content.fingerprint(PAGE().sections[8].data.blocks));
  assert.equal(check([{ path: BLOCKS, value: [{ type: "heading", text: "" }] }]).errors[`${BLOCKS}/0`], "Please enter the heading, or delete the block.");
  assert.equal(check([{ path: `${BLOCKS}/1/text`, value: "x" }]).errors[`${BLOCKS}/1/text`], "That part of the page can't be changed here.", "a block is no field of its own any more");
});

test("listFromEdit: a stored list opens in the builder exactly as it was saved", () => {
  const wanted = [card("Mission", "<p>To <strong>connect</strong> dogs.</p>", 1), card("Values", "<p>Kind.</p>", 1)];
  const edit = check([{ path: CARDS, value: wanted }]).edits[0];
  assert.deepEqual(lists.listFromEdit(listOf("value_section"), edit), wanted);
  // Stored origins that no longer point at an entry of the file are dropped, never trusted.
  assert.deepEqual(lists.listFromEdit(listOf("value_section"), { ...edit, origins: [9, "x"] }).map((e) => e.origin), [null, null]);
});

test("diffList: what publishing a list would change, entry by entry - changed, added, removed, moved", () => {
  const field = listOf("value_section");
  const from = field.value;
  const to = [{ origin: 1, title: "Mission", body: "<p>To connect dogs.</p>" }, { origin: 0, title: "Our vision", body: "<p>To create parks.</p>" }, { origin: 0, title: "Values", body: "<p>Kind.</p>" }];
  assert.deepEqual(
    lists.diffList(field, from, to).map((c) => [c.label, c.change, c.from, c.to]),
    [
      ["Card 1 · Title", "changed", "Vision", "Our vision"],
      ["Card 2 (Mission)", "moved", "Position 2", "Position 1"],
      ["Card 3 (Values)", "added", "", "Values"],
    ]
  );
  assert.deepEqual(lists.diffList(field, from, [from[1]]).map((c) => [c.label, c.change, c.from, c.to]), [["Card 1 (Vision)", "removed", "Vision", ""]]);
  assert.deepEqual(lists.diffList(field, from, from), []);

  const article = listOf("article_section");
  const blocks = [...article.value, { type: "paragraph", html: "<p>More words.</p>" }];
  assert.deepEqual(lists.diffList(article, article.value, blocks), [{ label: "Paragraph", group: "1. About", change: "added", from: "", to: "<p>More words.</p>", format: "html" }]);
});

test("a row's text is a list of paragraphs even where the page file holds it as one line", () => {
  const page = { sections: [{ id: "benefits_section", enabled: true, data: { rows: [{ title: "Fenced", body: "One line only.", image: "a.webp" }, { title: "Private", body: ["First.", "Second."], image: "b.webp" }] } }] };
  const ROWS = "sections/benefits_section/data/rows";
  const rows = content.inventory(page).sections[0].fields[0];
  assert.deepEqual(rows.keys.map((k) => [k.key, k.kind]), [["title", "text"], ["body", "paragraphs"], ["image", "picture"]]);
  assert.deepEqual(rows.value.map((row) => row.body), [["<p>One line only.</p>"], ["<p>First.</p>", "<p>Second.</p>"]]);
  assert.deepEqual(content.check(page, [{ path: ROWS, value: rows.value }], { pictureExists }).edits, [], "the file's own rows are not a change");
  const changed = content.check(page, [{ path: ROWS, value: [{ ...rows.value[0], body: ["<p>One line only.</p>", "<p>And a second.</p>"] }, rows.value[1]] }], { pictureExists });
  assert.deepEqual(changed.errors, {});
  assert.deepEqual(changed.edits[0].text.map((row) => row.body), [["One line only.", "And a second."], ["First.", "Second."]], "the app reads a row's text as one line or as a list");
});

test("a word of the page itself (not of a section) is offered and stored by its own path", () => {
  const page = { screen: "spacesize", version: 1, mobile_header_title: "How to estimate your space size?", seo: { title: "Space size" }, sections: [] };
  const inv = content.inventory(page);
  assert.deepEqual(inv.page_fields.map((f) => [f.path, f.label, f.kind, f.format, f.value, f.required, f.max]), [["page/mobile_header_title", "Title in the phone's top bar", "text", "text", "How to estimate your space size?", true, 80]]);
  const stored = content.check(page, [{ path: "page/mobile_header_title", value: " Estimate your space " }], { pictureExists });
  assert.deepEqual([stored.errors, stored.edits], [{}, [{ path: "page/mobile_header_title", value: "Estimate your space", was: content.fingerprint("How to estimate your space size?") }]]);
  assert.equal(content.check(page, [{ path: "page/mobile_header_title", value: "" }], { pictureExists }).errors["page/mobile_header_title"], "Please enter the title in the phone's top bar.", "a page word has no section to switch off");
  for (const path of ["page/screen", "page/version", "page/seo", "page/sections", "page/__proto__", "page/mobile_header_title/0"]) {
    assert.equal(content.check(page, [{ path, value: "x" }], { pictureExists }).errors[path], "That part of the page can't be changed here.", path);
    assert.equal(content.valueAt(page, path), content.MISSING, path);
  }
  assert.equal(content.valueAt(page, "page/mobile_header_title"), "How to estimate your space size?");
  assert.deepEqual([...content.staleOf(page, [{ path: "page/mobile_header_title", value: "x", was: content.fingerprint("Old title") }])], ["page/mobile_header_title"]);
});
