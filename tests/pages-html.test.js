// Page manager - HTML in the long text of the app pages (owner, 8 Dec 2026: "html compatible chaiyye",
// "har scenarios cover karke"). What the server keeps of an admin's HTML, the HTML it starts the editor
// from (the page file's plain words), and the plain words it keeps for apps that cannot show HTML.
// Pure functions: no database, no files.
const { test } = require("node:test");
const assert = require("node:assert/strict");

const html = require("../src/modules/pages/pages.html");

test("clean: scripts, styles, frames, pictures and every attribute but a link's address are removed; the words stay", () => {
  const out = html.clean('Hi <script>alert(1)</script><b onclick="x()" style="color:red" class="c">bold</b> & <i>it</i><img src=x onerror=alert(1)><iframe src="x"></iframe><style>p{}</style>');
  assert.equal(out.html, "<p>Hi <strong>bold</strong> &amp; <em>it</em></p>");
  assert.equal(out.cleaned, true, "something was taken out, so the admin is told");
});

test("clean: a link keeps only an https, http, mailto or tel address, or one inside the site; anything else becomes plain words", () => {
  const out = html.clean('<p><a href="javascript:alert(1)">bad</a> <a href="//evil.example">pr</a> <a href="data:text/html,x">d</a> <a>none</a> <a href="mailto:{{SUPPORT_EMAIL}}">mail</a> <a href="/terms-of-service" target="_blank">rel</a> <a href="https://x.example/a?b=1&amp;c=2">x</a> <a href="tel:+61400000000">call</a></p>');
  assert.equal(out.html, '<p>bad pr d none <a href="mailto:{{SUPPORT_EMAIL}}">mail</a> <a href="/terms-of-service">rel</a> <a href="https://x.example/a?b=1&amp;c=2">x</a> <a href="tel:+61400000000">call</a></p>');
});

test("clean: the allowed tags pass, old tags take their modern name, and loose words are put in a paragraph", () => {
  const out = html.clean("<h1>Title</h1>Loose words<ul><li><p>one</p></li><li>two</li></ul><ol><li>first</li></ol><blockquote>q</blockquote><div>block</div>x<sup>2</sup><sub>3</sub><u>u</u><s>s</s>");
  assert.equal(out.html, "<h2>Title</h2><p>Loose words</p><ul><li><p>one</p></li><li>two</li></ul><ol><li>first</li></ol><blockquote>q</blockquote><p>block</p><p>x<sup>2</sup><sub>3</sub><u>u</u><s>s</s></p>");
});

test("clean: empty paragraphs at the start and the end are dropped; cleaning twice changes nothing", () => {
  assert.equal(html.clean("<p></p><p><br></p><p>text</p><p> </p><p>&nbsp;</p>").html, "<p>text</p>");
  const once = html.clean('<p>A <strong>b</strong> &amp; "c" 🐶<br>d</p><ul><li>e</li></ul>').html;
  assert.equal(html.clean(once).html, once);
  assert.equal(html.clean(once).cleaned, false);
  assert.equal(html.clean("").html, "");
  assert.equal(html.clean("<p></p>").html, "");
});

test("isHtml: a value with a tag is HTML; words with < or > in them are not", () => {
  assert.equal(html.isHtml("<p>x</p>"), true);
  assert.equal(html.isHtml("Hello<br/>there"), true);
  assert.equal(html.isHtml("5 < 6 and 7 > 3"), false);
  assert.equal(html.isHtml("Plain words"), false);
  assert.equal(html.isHtml("<3 dogs"), false);
});

test("fromText: the file's words become the editor's HTML - special characters kept as words, line breaks and paragraphs kept", () => {
  assert.equal(html.fromText("Tom & Jerry <3"), "<p>Tom &amp; Jerry &lt;3</p>");
  assert.equal(html.fromText("Line one\nLine two"), "<p>Line one<br />Line two</p>");
  assert.equal(html.fromText("Part one\n\nPart two"), "<p>Part one</p><p>Part two</p>");
  assert.equal(html.fromText("Mail {{SUPPORT_EMAIL}} 🐶"), "<p>Mail {{SUPPORT_EMAIL}} 🐶</p>");
  assert.equal(html.fromText(""), "");
});

test("fromText: on the legal pages **words** are bold and a block's links become real links, matched the way the app matches them", () => {
  const legal = { bold: true, links: [{ text: "{{SUPPORT_EMAIL}}", url: "mailto:{{SUPPORT_EMAIL}}" }, { text: "Terms of Service", url: "/terms-of-service" }] };
  assert.equal(
    html.fromText("**Note:** write to {{SUPPORT_EMAIL}} and read the Terms of Service.", legal),
    '<p><strong>Note:</strong> write to <a href="mailto:{{SUPPORT_EMAIL}}">{{SUPPORT_EMAIL}}</a> and read the <a href="/terms-of-service">Terms of Service</a>.</p>'
  );
  assert.equal(html.fromText("**Not bold** here", { bold: false }), "<p>**Not bold** here</p>", "the content pages show stars as stars");
  assert.equal(html.fromText("Terms of Service first, then {{SUPPORT_EMAIL}}", legal), '<p>Terms of Service first, then <a href="mailto:{{SUPPORT_EMAIL}}">{{SUPPORT_EMAIL}}</a></p>', "the app looks for each link after the one before it, so this one is not a link there either");
});

test("toText: the words kept for apps without HTML - paragraphs, line breaks, lists, numbered lists and links become plain words", () => {
  assert.equal(html.toText("<p>One<br />Two</p><p>Three</p>"), "One\nTwo\n\nThree");
  assert.equal(html.toText("<p>Intro</p><ul><li>a</li><li><p>b</p><ul><li>b1</li></ul></li></ul><ol><li>x</li><li>y</li></ol>"), "Intro\n\n• a\n• b\n  ◦ b1\n\n1. x\n2. y");
  assert.equal(html.toText('<p>Read the <a href="/t">Terms</a> &amp; "notes" &lt;now&gt; 🐶</p>'), 'Read the Terms & "notes" <now> 🐶');
  assert.equal(html.toText("<h2>Title</h2><blockquote>Quote</blockquote>"), "Title\n\nQuote");
  assert.equal(html.toText("<p><strong>Bold</strong> and <em>soft</em></p>"), "Bold and soft");
  assert.equal(html.toText("<p><strong>Bold</strong> and <em>soft</em></p>", { bold: true }), "**Bold** and soft", "older apps still show bold on the legal pages");
  assert.equal(html.toText(""), "");
});

test("round trip: a file's own words survive fromText then toText unchanged, so an older app sees exactly what it showed before", () => {
  const legal = { bold: true, links: [{ text: "{{SUPPORT_EMAIL}}", url: "mailto:{{SUPPORT_EMAIL}}" }] };
  for (const [words, options] of [
    ["Plain sentence with & and < and > and \"quotes\".", undefined],
    ["Line one\nLine two\n\nNew part", undefined],
    ["**Cancellations:** email {{SUPPORT_EMAIL}} within **48 hours**.", legal],
    ["Emoji 🐶 and accents café, Māori, 日本語", undefined],
  ]) {
    assert.equal(html.toText(html.fromText(words, options), options), words);
  }
});

test("plainLength and isEmpty measure the words a reader sees, not the tags", () => {
  assert.equal(html.isEmpty("<p></p>"), true);
  assert.equal(html.isEmpty("<p><br /></p><p>&nbsp;</p>"), true);
  assert.equal(html.isEmpty("<p>x</p>"), false);
  assert.equal(html.plainText("<p>A <strong>b</strong></p>"), "A b");
});

test("bold up to the first colon (a list's bold_prefix_until_colon): the start HTML bolds it, and older apps are not sent ** they would show", () => {
  const prefix = { bold: true, boldPrefix: true, links: [{ text: "support", url: "/support" }] };
  assert.equal(html.fromText("Refunds: ask support for **help**", prefix), '<p><strong>Refunds:</strong> ask <a href="/support">support</a> for <strong>help</strong></p>');
  assert.equal(html.fromText("No colon here", prefix), "<p>No colon here</p>");
  assert.equal(html.toText(html.fromText("Refunds: ask support for **help**", prefix), prefix), "Refunds: ask support for **help**", "the app bolds the part up to the colon itself");
  assert.equal(html.toText("<p><strong>Refunds: all</strong> of them</p>", prefix), "Refunds: all of them", "stars around a colon would show as stars in the bold part");
});

test("toText never leaves stars an older app would show: empty, nested and line-crossing bold", () => {
  assert.equal(html.toText("<p>a<strong></strong>b</p>", { bold: true }), "ab");
  assert.equal(html.toText("<p><strong>a<strong>b</strong>c</strong></p>", { bold: true }), "**abc**");
  assert.equal(html.toText("<p><strong>one<br />two</strong></p>", { bold: true }), "one\ntwo");
});
