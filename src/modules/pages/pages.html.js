// Page manager - HTML in the long text of the app pages (owner, 8 Dec 2026: "html compatible chaiyye",
// "har scenarios cover karke").
//
// The admin writes HTML in a rich text editor. Before anything is stored, the server keeps only a
// small set of tags the app can show (ALLOWED_TAGS) and only a link's address, and only addresses
// that are https, http, mailto, tel or inside the site. Nothing that runs (scripts, event handlers,
// javascript: links), nothing that loads (pictures, frames) and no styling survives.
//
// Every HTML change is stored with plain words beside it (toText): an app that cannot show HTML (every
// app until the release that adds it) is served those words, so it never shows a tag.
//
// The page files hold plain words; fromText turns them into the editor's HTML, the way the app shows
// them today: line breaks, paragraphs, and on the legal pages **bold** words and the block's links.
const sanitizeHtml = require("sanitize-html");

/** The tags kept. The app's rich text renderer (sniff-react) draws exactly these. */
const ALLOWED_TAGS = Object.freeze(["p", "br", "strong", "em", "u", "s", "a", "ul", "ol", "li", "h2", "h3", "h4", "blockquote", "sup", "sub"]);
/* Tags that start a block of their own; loose words beside them are put in a paragraph. */
const BLOCK_TAGS = new Set(["p", "ul", "ol", "h2", "h3", "h4", "blockquote"]);
/* Old or heavier tags take the modern name the app knows. */
const RENAMED = Object.freeze({ b: "strong", i: "em", strike: "s", del: "s", ins: "u", h1: "h2", h5: "h4", h6: "h4", div: "p" });

const STRICT = {
  allowedTags: [...ALLOWED_TAGS],
  allowedAttributes: { a: ["href"] },
  allowedSchemes: ["https", "http", "mailto", "tel"],
  allowedSchemesAppliedToAttributes: ["href"],
  allowProtocolRelative: false,
  disallowedTagsMode: "discard",
  transformTags: RENAMED,
};
/* The same reading with nothing taken out: comparing the two shows whether cleaning removed anything. */
const LOOSE = {
  ...STRICT,
  allowedTags: false,
  allowVulnerableTags: true,
  allowedSchemes: ["https", "http", "mailto", "tel", "ftp", "file", "data", "javascript", "vbscript"],
  allowProtocolRelative: true,
  nonTextTags: [],
};

/* One piece of sanitize-html's output: a tag (with its attributes as written) or words. */
const TOKEN = /<(\/?)([a-z][a-z0-9]*)((?:\s+[a-z-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/gi;
const VOID_TAGS = new Set(["br", "img", "hr", "input", "wbr", "col", "area", "source", "embed", "meta", "link"]);
const HTML_TAG = /<\/?[a-z][a-z0-9]*(?:\s[^<>]*)?\/?>/i;

/**
 * Splits cleaned HTML into tags and words.
 *
 * @param {string} source - HTML as sanitize-html writes it.
 * @returns {Array<{type: 'open'|'close'|'void'|'text', tag?: string, raw: string, text?: string}>} The pieces in order.
 */
function tokens(source) {
  const out = [];
  for (const m of String(source).matchAll(TOKEN)) {
    if (m[5] !== undefined) out.push({ type: "text", raw: m[5], text: m[5] });
    else {
      const tag = m[2].toLowerCase();
      out.push({ type: m[1] ? "close" : m[4] || VOID_TAGS.has(tag) ? "void" : "open", tag, raw: m[0] });
    }
  }
  return out;
}

const ENTITIES = Object.freeze({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " });
/**
 * Turns HTML character references back into the characters they stand for.
 *
 * @param {string} text - Words as written in HTML.
 * @returns {string} The words themselves.
 */
function decode(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, name.toLowerCase()) ? ENTITIES[name.toLowerCase()] : whole;
  });
}
const escapeText = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttribute = (text) => escapeText(text).replace(/"/g, "&quot;");
/* A link whose address was removed is left as `<a>`: its words stay, the link goes. */
const unwrapBareLinks = (source) => source.replace(/<a>([\s\S]*?)<\/a>/g, "$1");
const blank = (text) => decode(text).replace(/[\s ]/g, "") === "";

/**
 * Puts loose words in paragraphs and drops empty paragraphs at the start and the end, so every value
 * is a list of blocks the app can lay out.
 *
 * @param {string} source - Cleaned HTML.
 * @returns {string} The same content as whole blocks.
 */
function asBlocks(source) {
  const blocks = [];
  let pending = "";
  let open = null;
  let depth = 0;
  let current = "";
  const flush = () => {
    if (pending.trim()) blocks.push(`<p>${pending.trim()}</p>`);
    pending = "";
  };
  for (const token of tokens(source)) {
    if (open) {
      current += token.raw;
      if (token.type === "open" && token.tag === open) depth += 1;
      if (token.type === "close" && token.tag === open && --depth === 0) {
        blocks.push(current);
        open = null;
        current = "";
      }
    } else if (token.type === "open" && BLOCK_TAGS.has(token.tag)) {
      flush();
      open = token.tag;
      depth = 1;
      current = token.raw;
    } else if (token.type === "close" && BLOCK_TAGS.has(token.tag)) {
      // A stray closing tag at the top: nothing to close, so it is left out.
    } else {
      pending += token.raw;
    }
  }
  if (open) blocks.push(current);
  flush();
  const empty = (block) => /^<(p|h2|h3|h4|blockquote)>/.test(block) && blank(block.replace(/<[^>]+>/g, ""));
  while (blocks.length && empty(blocks[0])) blocks.shift();
  while (blocks.length && empty(blocks[blocks.length - 1])) blocks.pop();
  return blocks.join("");
}

/**
 * Keeps only what the app can show of some HTML, in one fixed form (cleaning it again changes nothing).
 *
 * @param {string} input - HTML from the editor, or from anywhere.
 * @returns {{html: string, cleaned: boolean}} The kept HTML, and whether anything but the form was taken out.
 */
function clean(input) {
  const source = typeof input === "string" ? input : "";
  const strict = unwrapBareLinks(sanitizeHtml(source, STRICT));
  const loose = unwrapBareLinks(sanitizeHtml(source, LOOSE));
  return { html: asBlocks(strict), cleaned: strict !== loose };
}

/**
 * Whether a value is HTML (holds a tag) or plain words (which may hold a lone < or >).
 *
 * @param {string} value - The value.
 * @returns {boolean} True when it holds a tag.
 */
const isHtml = (value) => typeof value === "string" && HTML_TAG.test(value);

/**
 * The editor's HTML for words as a page file holds them, shown the way the app shows them today.
 *
 * @param {string} text - The plain words.
 * @param {{bold?: boolean, boldPrefix?: boolean, links?: Array<{text: string, url: string}>}} [options] -
 *   On the legal pages, **words** are bold, the words up to the first colon of a list point are bold
 *   when its list says so (bold_prefix_until_colon), and the block's links are drawn where their
 *   words are found after that part, one after another (sniff-react support-legal-page.tsx).
 * @returns {string} Clean HTML.
 */
function fromText(text, { bold = false, boldPrefix = false, links = [] } = {}) {
  const all = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!all.trim()) return "";
  let prefix = "";
  let words = all;
  const colon = boldPrefix ? all.indexOf(":") : -1;
  if (colon >= 0 && !all.slice(0, colon).includes("\n")) {
    prefix = `<strong>${escapeText(all.slice(0, colon + 1))}</strong>`;
    words = all.slice(colon + 1);
  }
  const valid = (Array.isArray(links) ? links : []).filter((link) => link && typeof link.text === "string" && link.text && typeof link.url === "string" && link.url);
  const pieces = [];
  let cursor = 0;
  for (const link of valid) {
    const at = words.indexOf(link.text, cursor);
    if (at < 0) continue;
    if (at > cursor) pieces.push({ text: words.slice(cursor, at) });
    pieces.push({ text: link.text, url: link.url });
    cursor = at + link.text.length;
  }
  if (cursor < words.length) pieces.push({ text: words.slice(cursor) });
  const inline = prefix + pieces
    .map((piece) => {
      if (piece.url) return `<a href="${escapeAttribute(piece.url)}">${escapeText(piece.text)}</a>`;
      const escaped = escapeText(piece.text);
      return bold ? escaped.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>") : escaped;
    })
    .join("");
  const paragraphs = inline.split(/\n{2,}/).map((part) => part.replace(/\n/g, "<br />"));
  return clean(paragraphs.map((part) => `<p>${part}</p>`).join("")).html;
}

/**
 * The plain words of some HTML, for an app that cannot show HTML: paragraphs apart by a blank line,
 * line breaks kept, lists as "•" and "1." lines, links as their words.
 *
 * @param {string} source - HTML.
 * @param {{bold?: boolean, boldPrefix?: boolean}} [options] - Write bold words as **words** (the legal
 *   pages show those bold), and leave out the stars around the part an older app already bolds by
 *   itself (up to the first colon of a list point marked bold_prefix_until_colon).
 * @returns {string} The words.
 */
function toText(source, { bold = false, boldPrefix = false } = {}) {
  const lists = [];
  let out = "";
  let strongDepth = 0;
  let strongStart = 0;
  const endLine = () => {
    if (out && !out.endsWith("\n")) out += "\n";
  };
  const newBlock = () => {
    if (lists.length || !out) return;
    out = out.replace(/\n*$/, "\n\n");
  };
  for (const token of tokens(clean(source).html)) {
    if (token.type === "text") out += decode(token.text.replace(/[\r\n\t]+/g, " ")).replace(/ /g, " ");
    else if (token.type === "void" && token.tag === "br") out += "\n";
    else if (token.tag === "strong") {
      if (token.type === "open" && strongDepth++ === 0) strongStart = out.length;
      if (token.type === "close" && strongDepth > 0 && --strongDepth === 0 && bold) {
        // The app's bold pattern (\*\*(.+?)\*\*) never crosses a line and needs a word between the
        // stars: anything else would show the stars themselves, so that bold is left out instead.
        const inner = out.slice(strongStart);
        if (inner.trim() && !inner.includes("\n")) out = `${out.slice(0, strongStart)}**${inner}**`;
      }
    } else if (token.type === "open" && (token.tag === "ul" || token.tag === "ol")) {
      newBlock();
      lists.push({ tag: token.tag, count: 0 });
    } else if (token.type === "close" && (token.tag === "ul" || token.tag === "ol")) lists.pop();
    else if (token.type === "open" && token.tag === "li") {
      endLine();
      const list = lists[lists.length - 1] || { tag: "ul", count: 0 };
      list.count += 1;
      out += `${"  ".repeat(Math.max(0, lists.length - 1))}${list.tag === "ol" ? `${list.count}. ` : lists.length > 1 ? "◦ " : "• "}`;
    } else if (token.type === "open" && BLOCK_TAGS.has(token.tag)) newBlock();
  }
  let text = out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (bold && boldPrefix) {
    // The older app draws the words up to the first colon bold and as they are, without reading
    // stars there: a bold that is exactly that part loses its stars, any other bold there loses
    // all of them, so no star is ever shown.
    const colon = text.indexOf(":");
    if (colon >= 0 && text.slice(0, colon + 1).includes("**")) {
      const exact = /^\*\*([^*:\n]*:)\*\*/.exec(text);
      text = exact ? exact[1] + text.slice(exact[0].length) : text.replace(/\*\*/g, "");
    }
  }
  return text;
}

/**
 * The plain words of some HTML with the links found in them, in the shape an older app's legal page
 * reads (sniff-react support-legal-page.tsx): the app looks each link's words up in the text, in
 * order. Bold that holds a link, or sits inside one, is left out: the stars would be found around the
 * link's words and shown.
 *
 * @param {string} source - HTML.
 * @param {{bold?: boolean}} [options] - Write bold words as **words**.
 * @returns {{text: string, links: Array<{text: string, url: string}>}} The words, and each link's words and address.
 */
function linkedText(source, { bold = false } = {}) {
  const parts = tokens(clean(source).html);
  const dropped = new Set();
  const open = [];
  let inLink = 0;
  parts.forEach((token, index) => {
    if (token.tag === "a" && token.type === "open") {
      inLink += 1;
      for (const strong of open) strong.holdsLink = true;
    } else if (token.tag === "a" && token.type === "close") inLink = Math.max(0, inLink - 1);
    else if (token.tag === "strong" && token.type === "open") open.push({ index, insideLink: inLink > 0, holdsLink: false });
    else if (token.tag === "strong" && token.type === "close") {
      const strong = open.pop();
      if (strong && (strong.insideLink || strong.holdsLink)) dropped.add(strong.index).add(index);
    }
  });
  const kept = parts.filter((_, index) => !dropped.has(index));
  const links = [];
  let link = null;
  for (const token of kept) {
    if (token.tag === "a" && token.type === "open") {
      const href = /\shref="([^"]*)"/.exec(token.raw);
      link = href ? { url: decode(href[1]), words: "" } : null;
    } else if (token.tag === "a" && token.type === "close") {
      const words = link ? decode(link.words.replace(/[\r\n\t]+/g, " ")).replace(/\u00a0/g, " ").trim() : "";
      if (link && words) links.push({ text: words, url: link.url });
      link = null;
    } else if (link && token.type === "text") link.words += token.text;
  }
  return { text: toText(kept.map((token) => token.raw).join(""), { bold }), links };
}

/** The words a reader sees in some HTML, without formatting. */
const plainText = (source) => toText(source);
/** Whether some HTML shows no words at all (only empty paragraphs, line breaks or spaces). */
const isEmpty = (source) => blank(plainText(source));

module.exports = { ALLOWED_TAGS, clean, isHtml, fromText, toText, linkedText, plainText, isEmpty, decode };
