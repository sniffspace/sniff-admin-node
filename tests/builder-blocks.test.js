// Page builder P2.2 (owner's go, 9 December 2026): the block checker. Every tree a builder draft
// holds is checked on the server before it is stored: known block types and versions only; only
// the fields a block has, each within its type and limit; rich text cleaned against the app's
// allow-list; links only https, mailto, tel and the site's own addresses; pictures only the app's
// own files or our storage; embeds only from allowed sites; ids unique; depth bounded. A draft may
// be unfinished (a required field empty); publishing may not. Plain functions: no database.
const { test } = require("node:test");
const assert = require("node:assert/strict");

const blocks = require("../src/modules/builder/builder.blocks");

const OPTIONS = { mediaOrigins: ["https://media.sniffspace.example"], embedHosts: ["www.google.com"] };
let seq = 0;
const node = (type, props = {}, extra = {}) => ({ id: `b${(seq += 1)}`, type, v: 1, props, ...extra });
const page = (...children) => ({ sections: [node("section", {}, { blocks: children })] });
const check = (content, mode = "draft", options = OPTIONS) => blocks.checkBlocks(content, { ...options, mode });
const codes = (result) => result.errors.map((e) => e.code);
const first = (result) => result.errors[0] || {};

test("P2.2: every basic block of the design has a type, and a good page passes unchanged", () => {
  for (const type of ["section", "box", "columns", "grid", "spacer", "divider", "heading", "text", "rich_text", "picture", "icon", "button", "link", "list", "badge", "quote", "video", "table", "tabs", "accordion", "carousel", "popup", "gallery", "show_more", "spaces_list", "reviews_list", "news_list", "page_list", "count", "form", "logo", "menu", "account_buttons", "social_links", "search_box", "app_badges", "embed"]) {
    assert.ok(blocks.BLOCKS[type], type);
    assert.ok(blocks.BLOCKS[type].versions.includes(1), type);
  }
  const content = page(
    node("heading", { text: "Dog parks \u{1F415} café", level: 2 }),
    node("text", { text: "Dogs under 20 kg & puppies: 100% welcome!" }),
    node("button", { label: "Find a space", href: "/find-a-space" }),
    node("picture", { src: "about-us-banner.webp", alt: "A dog running in a fenced paddock" }),
    node("columns", { count: 2 }, { blocks: [node("box", {}, { blocks: [node("badge", { text: "New" })] })] }),
  );
  const result = check(content, "publish");
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.deepEqual(result.content, content);
  assert.deepEqual(result.cleaned, []);
});

test("P2.2: an unknown type, an unknown version and a field the block does not have are refused, with the place named", () => {
  const unknown = check(page(node("marquee", { text: "x" })));
  assert.deepEqual({ ok: unknown.ok, code: first(unknown).code, path: first(unknown).path }, { ok: false, code: "unknown_type", path: "sections[0].blocks[0]" });
  assert.equal(first(check(page({ ...node("heading", { text: "x" }), v: 2 }))).code, "unknown_version");
  assert.equal(first(check(page({ ...node("heading", { text: "x" }), v: "1" }))).code, "unknown_version");
  const extra = check(page(node("heading", { text: "x", onclick: "alert(1)" })));
  assert.deepEqual({ code: first(extra).code, path: first(extra).path }, { code: "unknown_field", path: "sections[0].blocks[0].props.onclick" });
  assert.equal(first(check(page({ ...node("heading", { text: "x" }), script: "x" }))).code, "unknown_field");
  assert.equal(first(check(page("heading"))).code, "not_a_block");
  assert.equal(first(check({ sections: "none" })).code, "not_a_page");
  assert.equal(first(check({ sections: [], extra: 1 })).code, "unknown_field");
  assert.equal(first(check({ sections: [node("heading", { text: "x" })] })).code, "not_a_section");
});

test("P2.2: plain words keep every character but < and >, which are refused and said, never taken out quietly", () => {
  assert.equal(check(page(node("text", { text: "O'Brien & Jean-Luc: 2 acres, fully fenced! é中\u{1F415}" }))).ok, true);
  for (const text of ["<script>alert(1)</script>", "dogs < 20kg", "a > b", "<img src=x onerror=alert(1)>"]) {
    const result = check(page(node("text", { text })));
    assert.deepEqual({ code: first(result).code, path: first(result).path }, { code: "not_plain", path: "sections[0].blocks[0].props.text" }, text);
  }
  assert.equal(first(check(page(node("heading", { text: 5 })))).code, "wrong_type");
  assert.equal(first(check(page(node("heading", { text: "x".repeat(301) })))).code, "too_long");
  assert.equal(check(page(node("heading", { text: "x".repeat(300) }))).ok, true);
  assert.equal(first(check(page(node("heading", { text: "nul\u0000l" })))).code, "not_plain");
});

test("P2.2: rich text is cleaned to what the app can show; scripts, handlers, styles and unsafe links never survive", () => {
  const dirty = '<p onclick="steal()">Hello <b>dogs</b><script>alert(1)</script><img src=x onerror=alert(2)><a href="javascript:alert(3)">x</a> <a href="https://example.com" target="_blank" style="color:red">ok</a><iframe src="https://evil.example"></iframe></p>';
  const result = check(page(node("rich_text", { html: dirty })));
  assert.equal(result.ok, true);
  const html = result.content.sections[0].blocks[0].props.html;
  for (const bad of ["script", "onclick", "onerror", "javascript:", "iframe", "<img", "style=", "target="]) assert.equal(html.includes(bad), false, bad);
  assert.match(html, /<strong>dogs<\/strong>/);
  assert.match(html, /<a href="https:\/\/example\.com">ok<\/a>/);
  assert.deepEqual(result.cleaned, ["sections[0].blocks[0].props.html"]);
  const again = check(result.content);
  assert.deepEqual(again.cleaned, [], "cleaning again changes nothing");
  assert.equal(again.content.sections[0].blocks[0].props.html, html);
  assert.equal(first(check(page(node("rich_text", { html: `<p>${"x".repeat(200001)}</p>` })))).code, "too_long");
});

test("P2.2: a link may be https, mailto, tel, an address of the site or an anchor, and nothing else", () => {
  for (const href of ["https://example.com/a?b=1#c", "mailto:hello@example.com", "tel:+61400000000", "/find-a-space", "/", "#pricing", "/host-a-space?from=home#top"]) {
    assert.equal(check(page(node("button", { label: "Go", href }))).ok, true, href);
  }
  const bad = ["javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:x", "http://example.com", "//evil.example", "/\\evil.example", "\\\\evil.example", "ftp://x", "file:///etc/passwd", "https://", "https://user:pass@example.com", "example.com", "", "/a b", "https://exa mple.com", "blob:https://x", `https://example.com/${"a".repeat(2100)}`];
  for (const href of bad) {
    const result = check(page(node("button", { label: "Go", href })), "publish");
    assert.equal(result.ok, false, JSON.stringify(href));
    assert.ok(["bad_link", "too_long", "required"].includes(first(result).code), `${JSON.stringify(href)} -> ${first(result).code}`);
  }
  assert.equal(first(check(page(node("link", { text: "x", href: 7 })))).code, "wrong_type");
});

test("P2.2: a picture is one of the app's own files or comes from our storage; anywhere else is refused", () => {
  for (const src of ["about-us-banner.webp", "pages/hero 2.png", "https://media.sniffspace.example/p/abc123.webp"]) assert.equal(check(page(node("picture", { src, alt: "A dog" }))).ok, true, src);
  for (const src of ["https://evil.example/x.png", "https://media.sniffspace.example.evil.example/x.png", "http://media.sniffspace.example/x.png", "//media.sniffspace.example/x.png", "data:image/png;base64,AAAA", "javascript:alert(1)", "../../secret.png", "a/../../b.png", "x.svg", "x.php", "https://media.sniffspace.example@evil.example/x.png"]) {
    assert.equal(first(check(page(node("picture", { src, alt: "A dog" })))).code, "bad_picture", src);
  }
  assert.equal(first(check(page(node("picture", { src: "https://media.sniffspace.example/x.png", alt: "x" })), "draft", { mediaOrigins: [], embedHosts: [] })).code, "bad_picture", "no storage set up: only the app's own files");
});

test("P2.2: an embed loads only from an allowed site over https; with no site allowed, none is accepted", () => {
  assert.equal(check(page(node("embed", { url: "https://www.google.com/maps/embed?pb=1", title: "Map" }))).ok, true);
  for (const url of ["https://evil.example/", "https://www.google.com.evil.example/", "http://www.google.com/", "javascript:alert(1)", "//www.google.com/", "https://www.google.com@evil.example/"]) {
    assert.equal(first(check(page(node("embed", { url, title: "Map" })))).code, "bad_embed", url);
  }
  assert.equal(first(check(page(node("embed", { url: "https://www.google.com/maps", title: "Map" })), "draft", { mediaOrigins: [], embedHosts: [] })).code, "bad_embed");
});

test("P2.2: a video comes from our storage, YouTube or Vimeo, named by its id, never by a free address", () => {
  assert.equal(check(page(node("video", { source: "youtube", video_id: "dQw4w9WgXcQ", title: "Tour" }))).ok, true);
  assert.equal(check(page(node("video", { source: "vimeo", video_id: "123456789", title: "Tour" }))).ok, true);
  assert.equal(check(page(node("video", { source: "storage", src: "https://media.sniffspace.example/v/tour.mp4", title: "Tour" }))).ok, true);
  assert.equal(first(check(page(node("video", { source: "youtube", video_id: "x\"><script>", title: "Tour" })))).code, "bad_value");
  assert.equal(first(check(page(node("video", { source: "dailymotion", video_id: "x", title: "Tour" })))).code, "bad_value");
  assert.equal(first(check(page(node("video", { source: "storage", src: "https://evil.example/v.mp4", title: "Tour" })))).code, "bad_video");
});

test("P2.2: numbers, choices and switches are held to their own values", () => {
  assert.equal(first(check(page(node("heading", { text: "x", level: 7 })))).code, "bad_value");
  assert.equal(first(check(page(node("heading", { text: "x", level: 2.5 })))).code, "bad_value");
  assert.equal(first(check(page(node("columns", { count: 7 })))).code, "bad_value");
  assert.equal(check(page(node("columns", { count: 6 }))).ok, true);
  assert.equal(first(check(page(node("columns", { count: 0 })))).code, "bad_value");
  assert.equal(first(check(page(node("button", { label: "x", href: "/", new_tab: "yes" })))).code, "wrong_type");
  assert.equal(first(check(page(node("list", { items: "one" })))).code, "wrong_type");
  assert.equal(first(check(page(node("list", { items: Array.from({ length: 201 }, () => ({ text: "x" })) })))).code, "too_many");
  assert.equal(first(check(page(node("list", { items: [{ text: "ok" }, { text: "<b>" }] })))).path, "sections[0].blocks[0].props.items[1].text");
  assert.equal(first(check(page(node("list", { items: [{ text: "ok", href: "javascript:x" }] })))).code, "unknown_field");
});

test("P2.2: style and advanced settings take only token names and their own choices, never raw CSS", () => {
  const good = node("heading", { text: "x" }, { style: { colour: "text.primary", spacing_top: { phone: "space.sm", desktop: "space.lg" } }, advanced: { anchor: "pricing", hide_on: ["phone"], show_to: "signed_in", label: "Prices", effect: "fade_in" } });
  assert.deepEqual(check(page(good)).errors, []);
  for (const style of [{ colour: "red; background:url(javascript:x)" }, { colour: "#ff0000" }, { position: "fixed" }, { colour: { watch: "x" } }, { colour: 5 }, "color:red"]) {
    assert.equal(check(page(node("heading", { text: "x" }, { style }))).ok, false, JSON.stringify(style));
  }
  for (const advanced of [{ anchor: "a b" }, { anchor: "\"><script>" }, { hide_on: ["watch"] }, { show_to: "admins" }, { effect: "explode" }, { onclick: "x" }, { label: "<b>" }]) {
    assert.equal(check(page(node("heading", { text: "x" }, { advanced }))).ok, false, JSON.stringify(advanced));
  }
});

test("P2.2: only a block that holds others may have blocks; ids are unique and well formed", () => {
  assert.equal(first(check(page(node("heading", { text: "x" }, { blocks: [node("text", { text: "y" })] })))).code, "no_children");
  assert.equal(first(check(page(node("box", {}, { blocks: "x" })))).code, "wrong_type");
  const twin = node("text", { text: "a" });
  const doubled = check(page(twin, { ...twin }));
  assert.deepEqual({ code: first(doubled).code, path: first(doubled).path }, { code: "duplicate_id", path: "sections[0].blocks[1].id" });
  for (const id of ["", "a b", "x".repeat(65), 5, "<x>", undefined]) assert.equal(first(check(page({ ...node("text", { text: "a" }), id }))).code, "bad_id", String(id));
  assert.equal(first(check({ sections: [node("section", {}, { blocks: [node("section", {}, { blocks: [] })] })] })).code, "misplaced", "a section only at the top");
});

test("P2.2: a very deep tree is refused without being walked to the bottom, and errors stop at 50", () => {
  let deep = node("text", { text: "bottom" });
  for (let i = 0; i < 5000; i += 1) deep = { id: `d${i}`, type: "box", v: 1, props: {}, blocks: [deep] };
  const result = check(page(deep));
  assert.equal(result.ok, false);
  assert.equal(codes(result).includes("too_deep"), true);
  const many = check(page(...Array.from({ length: 200 }, () => node("marquee"))));
  assert.equal(many.errors.length, 50);
  assert.equal(many.more, true);
});

test("P2.2: a draft may be unfinished, publishing may not: a required field left empty is named", () => {
  const unfinished = page(node("heading", { text: "" }), node("picture", { src: "about-us-banner.webp", alt: "" }), node("button", { label: "Go" }));
  assert.equal(check(unfinished, "draft").ok, true);
  const result = check(unfinished, "publish");
  assert.deepEqual(result.errors.map((e) => [e.code, e.path]), [["required", "sections[0].blocks[0].props.text"], ["required", "sections[0].blocks[1].props.alt"], ["required", "sections[0].blocks[2].props.href"]]);
  assert.match(result.errors[0].message, /Heading/);
  const decorative = page(node("picture", { src: "about-us-banner.webp", alt: "", decorative: true }));
  assert.equal(check(decorative, "publish").ok, true, "a decorative picture needs no description");
});

test("P2.2: the content given is never changed; the cleaned copy is what is stored", () => {
  const content = page(node("rich_text", { html: "<p>Hi<script>x</script></p>" }));
  const before = JSON.stringify(content);
  const result = check(content);
  assert.equal(JSON.stringify(content), before);
  assert.notEqual(result.content, content);
  assert.equal(result.content.sections[0].blocks[0].props.html.includes("script"), false);
});

test("P2.3b: a Saved section is named by its key at the top of a page, beside the sections, and nowhere else", () => {
  const saved = (key) => node("saved_section", key === undefined ? {} : { key });
  const content = { sections: [node("section", {}, { blocks: [] }), saved("guest_acknowledgement")] };
  assert.deepEqual(check(content, "publish").errors, []);
  assert.equal(first(check(page(saved("guest_acknowledgement")))).code, "misplaced", "never inside a section");
  assert.equal(first(check({ sections: [saved("Not A Key")] })).code, "bad_value");
  assert.equal(first(check({ sections: [{ ...saved("ok"), blocks: [] }] })).code, "no_children");
  assert.equal(check({ sections: [saved()] }, "draft").ok, true);
  assert.deepEqual([first(check({ sections: [saved()] }, "publish")).code, first(check({ sections: [saved()] }, "publish")).path], ["required", "sections[0].props.key"]);
  const inside = blocks.checkBlocks(content, { ...OPTIONS, savedSections: false });
  assert.deepEqual([first(inside).code, first(inside).path], ["not_allowed_here", "sections[1]"], "a Saved section or a header cannot hold another Saved section");
});

test("P2.5: a Count block counts what the site can answer: spaces, reviews, dogs, completed bookings, hosts or guests", () => {
  // dogs and completed_bookings are the homepage's own numbers today, so its figures can become Count blocks.
  for (const of of ["spaces", "reviews", "dogs", "completed_bookings", "hosts", "guests"]) {
    assert.equal(check(page(node("count", { of })), "publish").ok, true, of);
  }
  for (const of of ["visitors", "Dogs", "", "bookings"]) {
    const result = check(page(node("count", { of })), "publish");
    assert.equal(result.ok, false, of);
    assert.equal(first(result).path.endsWith(".props.of"), true, of);
  }
});

// Page builder P2.4 (10 December 2026): the old-app view's contract. The import keeps the screen's
// original JSON and where each block came from in `old_app`, and each block it makes names its link
// with `from`. sniff-node uses them only while `old_app` has the fingerprint the import recorded, so
// the checker keeps both exactly as they are (it never cleans the original: it is today's file) and
// refuses only what is not well formed.
const OLD_APP = () => ({
  screen: "about",
  base: { screen: "about", sections: [{ id: "hero_section", enabled: true, data: { title: "About Us", note: "Kept <as> it was" } }] },
  links: { s0: { at: "/sections/0", map: { "/text": "/data/title" } } },
});

test("P2.4: an imported page keeps its old_app and the link each block names, exactly as they are", () => {
  const content = { sections: [node("section", {}, { from: "s0", blocks: [node("heading", { text: "About Us", level: 1 }, { from: "s0-title" })] })], old_app: OLD_APP() };
  const result = check(content, "publish");
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.deepEqual(result.content, content);
  assert.equal(JSON.stringify(result.content.old_app), JSON.stringify(OLD_APP()), "the original and its links are kept byte for byte");
  assert.deepEqual(result.cleaned, []);
  const without = page(node("heading", { text: "A new page" }));
  assert.deepEqual(check(without).content, without, "a page made in the builder has neither");
  assert.equal(Object.hasOwn(check(without).content, "old_app"), false);
});

test("P2.4: a link name or an old_app that is not well formed is refused, with the place named", () => {
  for (const bad of [7, "", "x".repeat(65), "a b", "__proto__", "constructor", null, { at: "/sections/0" }]) {
    const result = check({ sections: [node("section", {}, { from: bad })] });
    assert.equal(result.ok, false, `refused: ${JSON.stringify(bad)}`);
    assert.equal(first(result).code, "bad_from");
    assert.equal(first(result).path, "sections[0].from");
    assert.match(first(result).message, /^Section: its link to the old app's screen is not valid\.$/);
  }
  const variants = [
    [],
    "about",
    null,
    { ...OLD_APP(), screen: "About!" },
    { ...OLD_APP(), screen: "x".repeat(101) },
    { ...OLD_APP(), base: [] },
    { ...OLD_APP(), links: [] },
    { ...OLD_APP(), links: null },
    { ...OLD_APP(), extra: 1 },
    { screen: "about", base: {} },
  ];
  for (const bad of variants) {
    const result = check({ sections: [node("section")], old_app: bad });
    assert.equal(result.ok, false, `refused: ${JSON.stringify(bad).slice(0, 40)}`);
    assert.deepEqual(codes(result), ["bad_old_app"]);
    assert.equal(first(result).path, "old_app");
    assert.equal(first(result).message, "The record of the old app's screen that this page keeps is not valid.");
    assert.equal(result.content, null);
  }
  assert.deepEqual(codes(check({ sections: [], legacy: {} })), ["unknown_field"], "any other part of a page is still refused");
});
