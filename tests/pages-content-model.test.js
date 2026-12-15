// Page manager (owner, 2026-12-08): the rules for what an admin may change on the app's content
// pages, worked out from the page file itself - which words, switches and pictures are offered,
// their limits, and how a change is checked and stored. Pure functions: no database, no files.
const { test } = require("node:test");
const assert = require("node:assert/strict");

const content = require("../src/modules/pages/pages.content");
const { PAGES } = require("../src/modules/pages/pages.registry");

const SCREEN = () => ({
  screen: "about",
  version: 1,
  mobile_header_title: "About",
  seo: { title: "About Us | Sniffspace" },
  sections: [
    {
      id: "hero_section",
      type: "hero_copy",
      enabled: true,
      data: { kicker: "Safe • Secure", title: "About Us", description: "Discover the story behind Sniffspace and how we connect dog owners.", desktop_background_image: "about-us-banner.webp", url: "/about-us", icon: "paw-icon" },
    },
    {
      id: "article_section",
      enabled: true,
      data: {
        title: "Terms",
        blocks: [
          { type: "heading", text: "1. About" },
          { type: "paragraph", text: "Write to {{SUPPORT_EMAIL}} for help.\nWe reply within two days.", links: [{ text: "{{SUPPORT_EMAIL}}", url: "mailto:{{SUPPORT_EMAIL}}", title: "Email us" }] },
          { type: "bullets", items: ["First point", "Second point"] },
        ],
      },
    },
    { id: "steps_section", type: "instruction_steps_section", enabled: false, data: { steps: [{ title: "Open the map", image: "map1.webp" }], states: ["New South Wales"] } },
    { id: "empty_section", type: "cta_copy", enabled: true, data: { title: "", image: "about.webp" } },
  ],
});
const field = (inv, path) => inv.sections.flatMap((s) => s.fields).find((f) => f.path === path);
const noPictures = () => false;
const BLOCKS = "sections/article_section/data/blocks";
const STEPS = "sections/steps_section/data/steps";
const DESCRIPTION = "sections/hero_section/data/description";
const SHIPPED_DESCRIPTION = "Discover the story behind Sniffspace and how we connect dog owners.";

test("the fingerprint is pinned to the same two values sniff-node checks", () => {
  assert.equal(content.fingerprint("About Us"), "0af528cbc9870e83");
  assert.equal(content.fingerprint(true), "b5bea41b6c623f7c");
});

test("the registry includes the application screens with a shared incident confirmation", () => {
  assert.equal(PAGES.length, 32);
  assert.equal(PAGES.filter((p) => p.group === "Site pages").length, 11);
  assert.equal(new Set(PAGES.map((p) => p.key)).size, 32);
  assert.equal(PAGES.filter((p) => p.group === "Content pages").length, 10);
  assert.equal(PAGES.filter((p) => p.group === "Support and legal").length, 11);
  // Owner, 8 Dec 2026: the Host and Guest Acknowledgement are two pages; the Dog Waiver shows the Guest
  // Acknowledgement's text (sniff-node fills it in), so it is not edited here, nor is the old combined page.
  assert.ok(PAGES.some((p) => p.key === "guest_acknowledgement" && p.file === "page/guest-acknowledgement.json" && p.path === "/guest-acknowledgement"));
  assert.ok(PAGES.some((p) => p.key === "host_acknowledgement" && p.file === "page/host-acknowledgement.json" && p.path === "/host-acknowledgement"));
  assert.ok(!PAGES.some((p) => p.key === "dog_waiver" || p.key === "host_guest_waiver"));
  assert.equal(PAGES.filter((p) => /injury/i.test(p.key + p.file + p.name)).length, 1);
  for (const page of PAGES) {
    assert.match(page.file, /^(page|myaccount)\/[a-z0-9-]+\.json$/, page.key);
    assert.match(page.path, /^\/(?:[a-z0-9-]+)?$/, page.key);
    assert.ok(page.name.trim(), page.key);
  }
});

test("the editor offers the words, each section's switch, the pictures and whole lists - never kinds, option lists or search titles", () => {
  const inv = content.inventory(SCREEN());
  assert.deepEqual(inv.sections.map((s) => [s.id, s.enabled, s.switch_path]), [
    ["hero_section", true, "sections/hero_section/enabled"],
    ["article_section", true, "sections/article_section/enabled"],
    ["steps_section", false, "sections/steps_section/enabled"],
    ["empty_section", true, "sections/empty_section/enabled"],
  ]);
  const paths = inv.sections.flatMap((s) => s.fields.map((f) => f.path));
  assert.deepEqual(paths, [
    "sections/hero_section/data/kicker",
    "sections/hero_section/data/title",
    DESCRIPTION,
    "sections/hero_section/data/desktop_background_image",
    "sections/article_section/data/title",
    BLOCKS,
    STEPS,
    "sections/empty_section/data/title",
    "sections/empty_section/data/image",
  ]);
  assert.deepEqual(inv.page_fields.map((f) => [f.path, f.label, f.value]), [["page/mobile_header_title", "Title in the phone's top bar", "About"]], "a word of the page itself");
  assert.ok(!paths.some((p) => /\/(url|icon|type|states)(\/|$)/.test(p)), "kinds, option lists and what the editor does not know stay as they are");
  assert.ok(!paths.some((p) => p.startsWith("seo/")), "search titles come from seo_meta, not from the page file");
  assert.ok(!paths.some((p) => p.startsWith(`${BLOCKS}/`) || p.startsWith(`${STEPS}/`)), "nothing inside a list is a field of its own: a list is changed whole");
});

test("each field carries a plain label, its kind, its limit and whether it may be left empty", () => {
  const inv = content.inventory(SCREEN());
  // Owner, 8 Dec 2026: the titles were confusing - a section is named for what it is on the page,
  // and says where it shows.
  assert.equal(inv.sections[0].label, "Top banner");
  assert.equal(inv.sections[0].description, "The picture and words across the top of the page.");
  assert.equal(inv.sections[0].heading, "About Us");
  assert.equal(inv.sections[1].label, "Page text");
  assert.equal(inv.sections[2].label, "Steps", "a section without a plain name keeps its own");
  assert.equal(inv.sections[2].description, "");
  const kicker = field(inv, "sections/hero_section/data/kicker");
  assert.deepEqual([kicker.label, kicker.kind, kicker.multiline, kicker.required, kicker.max], ["Line above the title", "text", false, true, 80]);
  assert.equal(kicker.format, "text");
  const description = field(inv, DESCRIPTION);
  assert.deepEqual([description.format, description.multiline, description.max], ["html", true, 20000], "long text is HTML, up to 20,000 characters with its formatting");
  assert.equal(description.html, `<p>${SHIPPED_DESCRIPTION}</p>`, "the editor starts from the words as the app shows them");
  assert.equal(field(inv, "sections/hero_section/data/title").format, "text", "titles stay plain words");
  assert.equal(field(inv, "sections/hero_section/data/title").html, undefined, "plain fields carry no HTML");
  const text = field(inv, BLOCKS);
  assert.deepEqual([text.kind, text.of, text.label, text.entry, text.min, text.max], ["list", "block", "Text", "Block", 1, 1000]);
  assert.deepEqual(text.value, [
    { type: "heading", text: "1. About" },
    { type: "paragraph", html: '<p>Write to <a href="mailto:{{SUPPORT_EMAIL}}">{{SUPPORT_EMAIL}}</a> for help.<br />We reply within two days.</p>' },
    { type: "bullets", items: [{ html: "<p>First point</p>", children: [] }, { html: "<p>Second point</p>", children: [] }] },
  ], "a legal text opens as the app shows it, link included");
  const steps = field(inv, STEPS);
  assert.deepEqual([steps.kind, steps.of, steps.label, steps.entry, steps.keys.map((k) => k.key)], ["list", "object", "Steps", "Step", ["title", "image"]]);
  assert.deepEqual(steps.value, [{ origin: 0, title: "Open the map", image: "map1.webp" }]);
  const empty = field(inv, "sections/empty_section/data/title");
  assert.equal(empty.required, false, "shipped empty, so it may stay empty");
  const background = field(inv, "sections/hero_section/data/desktop_background_image");
  assert.deepEqual([background.kind, background.label, background.locked], ["picture", "Background picture (computers)", false]);
});

test("a picture whose size only an app release can teach the phone app is shown but locked", () => {
  const picture = field(content.inventory(SCREEN()), STEPS).keys.find((k) => k.key === "image");
  assert.equal(picture.locked, true);
  assert.match(picture.lock_reason, /app release/);
});

test("a section id used twice is shown but cannot be changed: the app could not tell which one was meant", () => {
  const screen = SCREEN();
  screen.sections.push({ ...screen.sections[3] });
  const inv = content.inventory(screen);
  const twins = inv.sections.filter((s) => s.id === "empty_section");
  assert.equal(twins.length, 2);
  assert.ok(twins.every((s) => s.locked && s.fields.every((f) => f.locked)));
  const checked = content.check(screen, [{ path: "sections/empty_section/enabled", value: false }], { pictureExists: noPictures });
  assert.ok(checked.errors["sections/empty_section/enabled"]);
});

test("check: a change is stored with the fingerprint of the words it replaces; an unchanged value is dropped", () => {
  const out = content.check(SCREEN(), [
    { path: "sections/hero_section/data/title", value: "  About Sniffspace  " },
    { path: "sections/hero_section/data/kicker", value: "Safe • Secure" },
    { path: "sections/steps_section/enabled", value: true },
  ], { pictureExists: noPictures });
  assert.deepEqual(out.errors, {});
  assert.deepEqual(out.edits, [
    { path: "sections/hero_section/data/title", value: "About Sniffspace", was: content.fingerprint("About Us") },
    { path: "sections/steps_section/enabled", value: true, was: content.fingerprint(false) },
  ]);
});

test("check: limits at N-1, N and N+1, and only spaces is empty", () => {
  const max = field(content.inventory(SCREEN()), "sections/hero_section/data/kicker").max;
  const at = (n) => content.check(SCREEN(), [{ path: "sections/hero_section/data/kicker", value: "k".repeat(n) }], { pictureExists: noPictures }).errors["sections/hero_section/data/kicker"];
  assert.equal(at(max - 1), undefined);
  assert.equal(at(max), undefined);
  assert.equal(at(max + 1), `Line above the title can be up to ${max} characters.`);
  const blank = content.check(SCREEN(), [{ path: "sections/hero_section/data/kicker", value: "   " }], { pictureExists: noPictures });
  assert.equal(blank.errors["sections/hero_section/data/kicker"], "Please enter the line above the title. To hide it, switch its section off instead.");
  const optional = content.check(SCREEN(), [{ path: "sections/empty_section/data/title", value: "Now with words" }], { pictureExists: noPictures });
  assert.deepEqual(optional.errors, {});
});

test("check: < and >, control characters, line breaks where there were none and unknown {{settings}} are refused", () => {
  const errorFor = (path, value) => content.check(SCREEN(), [{ path, value }], { pictureExists: noPictures }).errors[path];
  const title = "sections/hero_section/data/title";
  assert.equal(errorFor(title, "<script>alert(1)</script>"), "Title can't contain < or >.");
  assert.equal(errorFor(title, "About\u0007Us"), "Title has a character that can't be shown. Please type it again.");
  assert.equal(errorFor(title, "About\nUs"), "Title must stay on one line.");
  assert.equal(errorFor(title, "Mail {{ADMIN_PASSWORD}}"), "Title has {{ADMIN_PASSWORD}}, which isn't one of the site's settings. Use one of: {{SUPPORT_EMAIL}}, {{SUPPORT_URL}}, {{FAQ_URL}}, {{FRONTEND_BASE_URL}}, {{CURRENCY}}.");
  assert.equal(errorFor(title, "Half {{SUPPORT_EMAIL"), "Title has {{ or }} that isn't a complete setting. Write a setting as {{SUPPORT_EMAIL}}.");
  assert.equal(errorFor(title, "Mail {{SUPPORT_EMAIL}} 🐶 'quotes' & “curly” — dash; DROP TABLE x;"), undefined, "settings, emoji, quotes and SQL-looking words are just words");
  assert.equal(errorFor(DESCRIPTION, "Line one\r\nLine two"), undefined, "plain words sent to an HTML field are taken as words");
  const stored = content.check(SCREEN(), [{ path: DESCRIPTION, value: "Line one\r\nLine two" }], { pictureExists: noPictures }).edits[0];
  assert.deepEqual(stored, { path: DESCRIPTION, value: "<p>Line one<br />Line two</p>", text: "Line one\nLine two", format: "html", was: content.fingerprint(SHIPPED_DESCRIPTION) });
});

test("check (HTML): the editor's HTML is cleaned, stored with plain words for older apps, and named when something was taken out", () => {
  const out = content.check(SCREEN(), [{ path: DESCRIPTION, value: '<p><b>Important:</b> write to <a href="mailto:{{SUPPORT_EMAIL}}" target="_blank">{{SUPPORT_EMAIL}}</a><script>steal()</script></p><ul><li>one</li></ul>' }], { pictureExists: noPictures });
  assert.deepEqual(out.errors, {});
  assert.deepEqual(out.edits[0], {
    path: DESCRIPTION,
    value: '<p><strong>Important:</strong> write to <a href="mailto:{{SUPPORT_EMAIL}}">{{SUPPORT_EMAIL}}</a></p><ul><li>one</li></ul>',
    text: "Important: write to {{SUPPORT_EMAIL}}\n\n• one",
    format: "html",
    was: content.fingerprint(SHIPPED_DESCRIPTION),
  });
  assert.deepEqual(out.cleaned, [DESCRIPTION], "the script was taken out, so the admin is told which field");
  const plain = content.check(SCREEN(), [{ path: DESCRIPTION, value: "<p><strong>Bold</strong> words</p>" }], { pictureExists: noPictures });
  assert.equal(plain.edits[0].text, "Bold words", "the content pages never showed **stars** as bold, so older apps get plain words there");
  assert.deepEqual(plain.cleaned, []);
});

test("check (HTML): the file's own words and lists in the editor's form are not a change, whichever way the editor wrote them", () => {
  const inv = content.inventory(SCREEN());
  const out = content.check(SCREEN(), [
    { path: DESCRIPTION, value: `<p>${SHIPPED_DESCRIPTION}</p><p></p>` },
    { path: BLOCKS, value: field(inv, BLOCKS).value },
    { path: STEPS, value: field(inv, STEPS).value },
    { path: "page/mobile_header_title", value: "About" },
  ], { pictureExists: noPictures });
  assert.deepEqual([out.errors, out.edits, out.cleaned], [{}, [], []]);
});

test("check (HTML): empty, the 20,000 limit at N-1, N and N+1, unknown settings in the words or a link, and control characters", () => {
  const path = "sections/hero_section/data/description";
  const errorFor = (value) => content.check(SCREEN(), [{ path, value }], { pictureExists: noPictures }).errors[path];
  for (const empty of ["<p></p>", "<p><br></p>", "<p>&nbsp;</p>", "   ", "<script>x()</script>"]) {
    assert.equal(errorFor(empty), "Please enter the description. To hide it, switch its section off instead.", empty);
  }
  const sized = (n) => `<p>${"d".repeat(n - 7)}</p>`;
  assert.equal(sized(20000).length, 20000);
  assert.equal(errorFor(sized(19999)), undefined);
  assert.equal(errorFor(sized(20000)), undefined);
  assert.equal(errorFor(sized(20001)), "Description can be up to 20,000 characters, including its formatting.");
  assert.match(errorFor("<p>Mail {{ADMIN_PASSWORD}}</p>"), /^Description has \{\{ADMIN_PASSWORD\}\}, which isn't one of the site's settings/);
  assert.match(errorFor('<p><a href="mailto:{{ADMIN_EMAIL}}">us</a></p>'), /^Description has \{\{ADMIN_EMAIL\}\}/);
  assert.equal(errorFor("<p>Half {{SUPPORT_EMAIL</p>"), "Description has {{ or }} that isn't a complete setting. Write a setting as {{SUPPORT_EMAIL}}.");
  assert.equal(errorFor("<p>Bell\u0007</p>"), "Description has a character that can't be shown. Please type it again.");
  assert.equal(errorFor("<p>5 &lt; 6 &amp; 🐶 “quotes”</p>"), undefined, "< and > are words in HTML, not tags");
  assert.equal(errorFor(42), "Please enter the description.", "a value of the wrong kind");
});

test("a legal list opens as the app shows it and is stored for older apps in the shape they read", () => {
  const screen = SCREEN();
  screen.sections[1].data.blocks.push({
    type: "bullets",
    bold_prefix_until_colon: true,
    links: [{ text: "help", url: "/help" }],
    items: ["Refunds: ask for help", { text: "Own: see the guide", links: [{ text: "guide", url: "/guide" }], children: ["Child: the guide and help"] }],
  });
  const text = field(content.inventory(screen), BLOCKS).value;
  // A point's own links, else its list's; a sub-point's, else its point's; bold up to the colon when the list says so.
  assert.deepEqual(text[3], {
    type: "bullets",
    items: [
      { html: '<p><strong>Refunds:</strong> ask for <a href="/help">help</a></p>', children: [] },
      { html: '<p><strong>Own:</strong> see the <a href="/guide">guide</a></p>', children: ['<p><strong>Child:</strong> the <a href="/guide">guide</a> and help</p>'] },
    ],
  });
  const changed = text.slice();
  changed[3] = { ...text[3], items: [{ html: "<p><strong>Refunds:</strong> ask us for <strong>help</strong></p>", children: [] }, text[3].items[1]] };
  const out = content.check(screen, [{ path: BLOCKS, value: changed }], { pictureExists: noPictures });
  assert.deepEqual(out.errors, {});
  assert.deepEqual(out.edits[0].text[3], {
    type: "bullets",
    items: ["**Refunds:** ask us for **help**", { text: "**Own:** see the guide", links: [{ text: "guide", url: "/guide" }], children: [{ text: "**Child:** the guide and help", links: [{ text: "guide", url: "/guide" }] }] }],
  });
  assert.equal(out.edits[0].was, content.fingerprint(screen.sections[1].data.blocks), "the whole text is the thing replaced");
});

test("check: switches take true or false; pictures take the original or a picture uploaded here, nothing else", () => {
  const exists = (name) => name === "pages/about-hero-0123456789ab.webp";
  const errorFor = (path, value) => content.check(SCREEN(), [{ path, value }], { pictureExists: exists }).errors[path];
  assert.equal(errorFor("sections/hero_section/enabled", "no"), "Choose whether the “Top banner” section is shown.");
  const picture = "sections/hero_section/data/desktop_background_image";
  assert.equal(errorFor(picture, "pages/about-hero-0123456789ab.webp"), undefined);
  assert.equal(errorFor(picture, "about-us-banner.webp"), undefined);
  for (const bad of ["https://evil.example/x.webp", "pages/../../.env", "pages/missing-0123456789ab.webp", "other.webp", "javascript:alert(1)"]) {
    assert.equal(errorFor(picture, bad), "That picture was not uploaded here. Please upload it again.", bad);
  }
  const locked = content.check(SCREEN(), [{ path: STEPS, value: [{ origin: 0, title: "Open the map", image: "pages/about-hero-0123456789ab.webp" }] }], { pictureExists: exists });
  assert.equal(locked.errors[`${STEPS}/0/image`], "This picture can't be changed without an app release.");
});

test("check: a part that can't be changed, a value of the wrong kind and the same part twice are refused by path", () => {
  const out = content.check(SCREEN(), [
    { path: "sections/hero_section/data/url", value: "/x" },
    { path: "seo/title", value: "x" },
    { path: "sections/nope/data/title", value: "x" },
    { path: "sections/hero_section/data/title", value: 42 },
    { path: "sections/article_section/data/title", value: "One" },
    { path: "sections/article_section/data/title", value: "Two" },
  ], { pictureExists: noPictures });
  assert.equal(out.errors["sections/hero_section/data/url"], "That part of the page can't be changed here.");
  assert.equal(out.errors["seo/title"], "That part of the page can't be changed here.");
  assert.equal(out.errors["sections/nope/data/title"], "That part of the page can't be changed here.");
  assert.equal(out.errors["sections/hero_section/data/title"], "Please enter the title.");
  assert.equal(out.errors["sections/article_section/data/title"], "This part of the page was sent twice.");
});

test("staleOf: an edit whose words the file no longer holds - changed or moved by a developer - is found", () => {
  const screen = SCREEN();
  const edits = [
    { path: "sections/hero_section/data/title", value: "New", was: content.fingerprint("About Us") },
    { path: "sections/article_section/data/blocks/0/text", value: "New", was: content.fingerprint("Old heading") },
    { path: "sections/gone/data/title", value: "New", was: content.fingerprint("x") },
  ];
  assert.deepEqual([...content.staleOf(screen, edits)].sort(), ["sections/article_section/data/blocks/0/text", "sections/gone/data/title"]);
  // A changed list replaces the whole list, so it is stale as soon as a developer changes any entry of the file's list.
  const list = { path: BLOCKS, format: "list", value: [], text: [], was: content.fingerprint(screen.sections[1].data.blocks) };
  assert.deepEqual([...content.staleOf(screen, [list])], []);
  screen.sections[1].data.blocks[0].text = "1. About us";
  assert.deepEqual([...content.staleOf(screen, [list])], [BLOCKS]);
});

test("a change inside a legal text is listed under the heading it follows; before any heading it has no heading", () => {
  const lists = require("../src/modules/pages/pages.lists");
  const screen = SCREEN();
  screen.sections[1].data.blocks = [
    { type: "paragraph", text: "Last updated: November 2026" },
    { type: "heading", text: "1. About" },
    { type: "paragraph", text: "One" },
    { type: "heading", text: "2. Bookings" },
    { type: "bullets", items: ["Four"] },
  ];
  const text = field(content.inventory(screen), BLOCKS);
  const to = structuredClone(text.value);
  to[0].html = "<p>Last updated: December 2026</p>";
  to[2].html = "<p>One, changed</p>";
  to[4].items[0].html = "<p>Five</p>";
  assert.deepEqual(lists.diffList(text, text.value, to).map((c) => [c.group, c.label, c.change]), [
    [undefined, "Paragraph", "changed"],
    ["1. About", "Paragraph", "changed"],
    ["2. Bookings", "Bullet list", "changed"],
  ]);
});

test("every section of the 21 pages has a plain name - none is left as its developer id", () => {
  const ids = ["hero_section", "value_section", "story_intro_section", "story_rows_section", "final_section", "members_section", "intro_section", "benefits_section", "host_steps_section", "guest_steps_section", "benefits_cards_section", "consideration_cards_section", "safety_cards_section", "space_size_instructions", "brochure_download_section", "media_cards_section", "header_section", "article_section", "tabs_section", "host_article_section", "guest_article_section"];
  const inv = content.inventory({ screen: "x", sections: ids.map((id) => ({ id, enabled: true, data: { title: "T" } })) });
  for (const section of inv.sections) {
    assert.ok(section.description, `${section.id} says where it shows`);
    assert.doesNotMatch(section.label, /section|Hero|Article|Final|Value$/, `${section.id} is named "${section.label}"`);
  }
  assert.equal(new Set(inv.sections.map((s) => s.label)).size, ids.length, "no two sections share a name");
});

// BUG (2026-12-08): on nine pages the app's top banner draws `locked_description` before any other
// description, so the admin's change to `description` was published but never shown. Only the
// words the app draws are offered; the others would be a box whose changes go nowhere.
test("a top banner with locked words offers only those words: the app never draws its other descriptions", () => {
  const screen = SCREEN();
  Object.assign(screen.sections[0].data, {
    locked_description: "The words the app draws on every screen.",
    desktop_description: "Never drawn on a computer.",
    mobile_description: "Never drawn on a phone.",
  });
  const inv = content.inventory(screen);
  const locked = field(inv, "sections/hero_section/data/locked_description");
  assert.ok(locked, "the locked words are offered");
  assert.equal(locked.label, "Description");
  // Drawn as plain words by the banner, so written as plain words.
  assert.equal(locked.format, "text");
  assert.equal(locked.value, "The words the app draws on every screen.");
  for (const key of ["description", "desktop_description", "mobile_description"]) {
    assert.equal(field(inv, `sections/hero_section/data/${key}`), undefined, `${key} is not offered`);
  }
  // A change to a description the app never draws is refused, not stored.
  const { errors } = content.check(screen, [{ path: DESCRIPTION, value: "<p>Changed</p>" }], { pictureExists: noPictures });
  assert.equal(errors[DESCRIPTION], "That part of the page can't be changed here.");
  const saved = content.check(screen, [{ path: "sections/hero_section/data/locked_description", value: "New words for the banner." }], { pictureExists: noPictures });
  assert.deepEqual(saved.errors, {});
  assert.equal(saved.edits[0].value, "New words for the banner.");
});

test("a top banner without locked words still offers its description", () => {
  assert.ok(field(content.inventory(SCREEN()), DESCRIPTION));
});
