// Page builder P1.3 (owner's go, 9 December 2026): a page's content is one JSON text in
// dtm_page.content, kept in one canonical form with its size and SHA-256, never cut short (the
// server is not in strict mode, so a value that is too long would be cut without an error).
// Pinned here: the canonical form, the hash, the 12 MB limit at 12 MB - 1, 12 MB and 12 MB + 1
// bytes (also with an emoji as the last character), the warning at 2 MB, the section and block
// limits of design section 9.3, every script and emoji kept exactly, a large page joined from parts
// and checked against the size and hash the sender gave, and stored text that no longer matches
// its hash refused. Nothing reaches a database: these are plain functions.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const content = require("../src/modules/builder/builder.content");

const MB = 1024 * 1024;
const sha256 = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");
const bytesOf = (text) => Buffer.byteLength(text, "utf8");

/** A page whose canonical text is exactly `bytes` long: {"t":"xxx..."} is the x's plus 8 bytes. */
const pageOfBytes = (bytes, last = "") => ({ t: "x".repeat(bytes - 8 - bytesOf(last)) + last });

test("P1.3: the limits are the design's (section 9.3)", () => {
  assert.equal(content.MAX_BYTES, 12 * MB);
  assert.equal(content.WARN_BYTES, 2 * MB);
  assert.equal(content.MAX_SECTIONS, 500);
  assert.equal(content.MAX_BLOCKS_PER_SECTION, 2000);
  assert.equal(content.MAX_DEPTH, 12);
  assert.equal(content.MAX_SECTION_BYTES, 4 * MB);
});

test("P1.3: the canonical form sorts every object's keys and has no spaces, so the same page always has the same text", () => {
  const one = { b: 1, a: { d: [3, { f: 4, e: 5 }], c: "x y" }, B: true, "é": null, aa: 0 };
  const two = { aa: 0, "é": null, B: true, a: { c: "x y", d: [3, { e: 5, f: 4 }] }, b: 1 };
  assert.equal(content.canonicalJson(one), '{"B":true,"a":{"c":"x y","d":[3,{"e":5,"f":4}]},"aa":0,"b":1,"é":null}');
  assert.equal(content.canonicalJson(two), content.canonicalJson(one));
  assert.equal(content.canonicalJson([1, -0, 1e21, 0.1 + 0.2, "a"]), '[1,0,1e+21,0.30000000000000004,"a"]');
  assert.equal(content.canonicalJson(Object.assign(Object.create(null), { z: 1, y: 2 })), '{"y":2,"z":1}');
});

test("P1.3: a value JSON cannot hold is refused, never dropped or changed quietly", () => {
  const refused = [undefined, { a: undefined }, [1, undefined], () => 1, Symbol("s"), 10n, NaN, Infinity, -Infinity, new Date(0), new Map(), { when: new Date(0) }, { [Symbol("k")]: 1 }];
  for (const value of refused) {
    assert.throws(() => content.canonicalJson(value), (error) => error.code === "not_json", String(typeof value));
    const result = content.prepareContent(value);
    assert.equal(result.ok, false);
    assert.equal(result.code, "not_json");
    assert.ok(result.message.length > 0);
  }
  let deep = [];
  for (let i = 0; i < 300; i += 1) deep = [deep];
  assert.equal(content.prepareContent({ sections: [], deep }).code, "not_json");
});

test("P1.3: the hash is the SHA-256 of the text's UTF-8 bytes", () => {
  assert.equal(content.hashOf(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(content.hashOf("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const result = content.prepareContent({ sections: [{ id: "s1", blocks: [{ type: "text", text: "Dogs \u{1F415}" }] }] });
  assert.equal(result.ok, true);
  assert.equal(result.hash, sha256(result.text));
  assert.equal(result.bytes, bytesOf(result.text));
});

test("P1.3: 12 MB - 1 and 12 MB are kept; 12 MB + 1 is refused with the limit named, never cut", () => {
  for (const [size, ok] of [[content.MAX_BYTES - 1, true], [content.MAX_BYTES, true], [content.MAX_BYTES + 1, false]]) {
    const result = content.prepareContent(pageOfBytes(size));
    assert.equal(result.ok, ok, `${size} bytes`);
    if (ok) assert.equal(result.bytes, size);
    else {
      assert.equal(result.code, "too_large");
      assert.match(result.message, /12 MB/);
      assert.equal(result.text, undefined);
    }
  }
});

test("P1.3: the limit counts bytes, not characters: an emoji as the last character is measured whole", () => {
  const dog = "\u{1F415}";
  assert.equal(bytesOf(dog), 4);
  const at = content.prepareContent(pageOfBytes(content.MAX_BYTES, dog));
  assert.equal(at.ok, true);
  assert.equal(at.bytes, content.MAX_BYTES);
  assert.ok(at.text.endsWith(`${dog}"}`));
  assert.equal(content.prepareContent(pageOfBytes(content.MAX_BYTES + 1, dog)).code, "too_large");
});

test("P1.3: a page from 2 MB up is kept with a warning to split it; below 2 MB there is none", () => {
  assert.equal(content.prepareContent(pageOfBytes(content.WARN_BYTES - 1)).warning, null);
  const at = content.prepareContent(pageOfBytes(content.WARN_BYTES));
  assert.equal(at.ok, true);
  assert.match(at.warning, /very large/);
});

test("P1.3: up to 500 sections; the 501st is refused", () => {
  const sections = (n) => ({ sections: Array.from({ length: n }, (_, i) => ({ id: `s${i}` })) });
  assert.equal(content.prepareContent(sections(500)).ok, true);
  const over = content.prepareContent(sections(501));
  assert.equal(over.code, "too_many_sections");
  assert.match(over.message, /500/);
});

test("P1.3: up to 2,000 blocks in one section, blocks inside blocks counted too", () => {
  const flat = (n) => ({ sections: [{ id: "s1", blocks: Array.from({ length: n }, () => ({ type: "text" })) }] });
  assert.equal(content.prepareContent(flat(2000)).ok, true);
  const over = content.prepareContent(flat(2001));
  assert.equal(over.code, "too_many_blocks");
  assert.match(over.message, /2,000/);
  const nested = (n) => ({ sections: [{ id: "s1", blocks: Array.from({ length: n }, () => ({ type: "group", blocks: [{ type: "text" }] })) }] });
  assert.equal(content.prepareContent(nested(1000)).ok, true);
  const extra = nested(1000);
  extra.sections[0].blocks.push({ type: "text" });
  assert.equal(content.prepareContent(extra).code, "too_many_blocks");
});

test("P1.3: up to 12 levels of blocks inside blocks; a 13th level is refused", () => {
  const nest = (levels) => ({ type: "group", blocks: levels > 1 ? [nest(levels - 1)] : [] });
  assert.equal(content.prepareContent({ sections: [{ id: "s1", blocks: [nest(12)] }] }).ok, true);
  const over = content.prepareContent({ sections: [{ id: "s1", blocks: [nest(13)] }] });
  assert.equal(over.code, "too_deep");
  assert.match(over.message, /12 levels/);
});

test("P1.3: a section of up to 4 MB is kept; one byte more asks for it to be split, nothing is cut", () => {
  const sectionOf = (bytes) => ({ id: "s", t: "x".repeat(bytes - bytesOf(JSON.stringify({ id: "s", t: "" }))) });
  const at = sectionOf(content.MAX_SECTION_BYTES);
  assert.equal(bytesOf(JSON.stringify(at)), content.MAX_SECTION_BYTES);
  assert.equal(content.prepareContent({ sections: [at] }).ok, true);
  const over = content.prepareContent({ sections: [{ id: "first" }, sectionOf(content.MAX_SECTION_BYTES + 1)] });
  assert.equal(over.code, "section_too_large");
  assert.match(over.message, /Section 2/);
  assert.match(over.message, /4 MB/);
});

test("P1.3: every script and emoji is kept exactly, measured in UTF-8 bytes", () => {
  const scripts = [
    "Café crème brûlée", "Ελληνικά", "Русский", "Հայերեն", "ქართული",
    "עברית", "العربية", "فارسی", "हिन्दी", "বাংলা", "தமிழ்",
    "ไทย", "ລາວ", "မြန်မာ", "ខ្មែរ", "中文", "日本語 ひらがな カタカナ",
    "한국어", "አማርኛ", "ᏣᎳᎩ", "\u{1F415}\u{1F43E}\u{1F9AE}", "\u{1F469}\u{1F3FD}‍\u{1F4BB}", "\u{1F3F3}️‍\u{1F308}",
    "é combined", "\u{1D518}\u{1D52B}\u{1D526}\u{1D520}\u{1D52C}\u{1D521}\u{1D522}", "zero​width", "lone \ud83d surrogate",
  ];
  for (const text of scripts) {
    const value = { title: text, sections: [{ id: "s1", blocks: [{ type: "text", text }] }] };
    const result = content.prepareContent(value);
    assert.equal(result.ok, true, text);
    assert.deepEqual(JSON.parse(result.text), value, text);
    assert.equal(result.bytes, bytesOf(result.text));
    assert.equal(result.hash, sha256(result.text));
  }
});

test("P1.3: a large page sent in parts is joined in order, checked against the sender's size and hash, and kept as one canonical text", () => {
  const value = { sections: [{ id: "s1", blocks: [{ type: "text", text: "Walks \u{1F415} and parks" }] }], title: "Parks" };
  const sent = JSON.stringify(value, null, 2);
  const cut = sent.indexOf("\u{1F415}") + 1; // inside the emoji's two UTF-16 halves
  const parts = [
    { index: 2, text: sent.slice(cut) },
    { index: 0, text: sent.slice(0, 10) },
    { index: 1, text: sent.slice(10, cut) },
  ];
  const result = content.joinParts(parts, { total: 3, bytes: bytesOf(sent), hash: sha256(sent) });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, value);
  assert.equal(result.text, content.canonicalJson(value));
  assert.equal(result.hash, sha256(result.text));
});

test("P1.3: parts that are missing, doubled, out of range, damaged or too big are refused; nothing is kept from them", () => {
  const sent = JSON.stringify({ sections: [], title: "x" });
  const whole = { total: 2, bytes: bytesOf(sent), hash: sha256(sent) };
  const halves = [{ index: 0, text: sent.slice(0, 5) }, { index: 1, text: sent.slice(5) }];
  assert.equal(content.joinParts(halves.slice(0, 1), whole).code, "parts_incomplete");
  assert.equal(content.joinParts([halves[0], halves[0]], whole).code, "parts_invalid");
  assert.equal(content.joinParts([halves[0], { index: 2, text: "}" }], whole).code, "parts_invalid");
  assert.equal(content.joinParts(halves, { ...whole, bytes: whole.bytes + 1 }).code, "parts_damaged");
  assert.equal(content.joinParts([halves[0], { index: 1, text: sent.slice(5).replace("x", "y") }], whole).code, "parts_damaged");
  assert.equal(content.joinParts(halves, { ...whole, bytes: content.MAX_BYTES + 1 }).code, "too_large");
  assert.equal(content.joinParts(halves, { ...whole, total: content.MAX_PARTS + 1 }).code, "parts_invalid");
  assert.equal(content.joinParts(halves, { ...whole, hash: "not a hash" }).code, "parts_invalid");
  const big = "x".repeat(content.PART_BYTES + 1);
  assert.equal(content.joinParts([{ index: 0, text: big }], { total: 1, bytes: bytesOf(big), hash: sha256(big) }).code, "parts_invalid");
  const broken = '{"sections":[';
  assert.equal(content.joinParts([{ index: 0, text: broken }], { total: 1, bytes: bytesOf(broken), hash: sha256(broken) }).code, "not_json");
  assert.equal(content.joinParts("parts", whole).code, "parts_invalid");
});

test("P1.3: stored text is trusted only while it matches its size and hash", () => {
  const { text, bytes, hash } = content.prepareContent({ sections: [{ id: "s1" }], title: "Café \u{1F415}" });
  assert.equal(content.verifyStored({ content: text, content_bytes: bytes, content_hash: hash }), true);
  assert.equal(content.verifyStored({ content: Buffer.from(text, "utf8"), content_bytes: bytes, content_hash: hash }), true);
  assert.equal(content.verifyStored({ content: text.replace("Caf", "Cof"), content_bytes: bytes, content_hash: hash }), false);
  assert.equal(content.verifyStored({ content: text, content_bytes: bytes + 1, content_hash: hash }), false);
  assert.equal(content.verifyStored({ content: null, content_bytes: 0, content_hash: null }), false);
  assert.equal(content.verifyStored(null), false);
});
