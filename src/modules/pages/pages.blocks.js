// Page manager - a legal text (a page's `blocks`) as the builder edits it: headings, paragraphs,
// bullet lists and numbered lists that an admin adds, removes, moves and changes (owner, 8 Dec 2026:
// "pura content sab kuch change kar sakte hai ab").
//
// The app draws exactly these four kinds, in any order, from any number of blocks
// (sniff-react support-legal-page.tsx), so a changed text needs no app release. A text is stored
// whole, in two shapes:
//   - for an app that reads HTML (asked with ?html=1): each block's words as cleaned HTML;
//   - for every other app (every app installed today): plain words in today's shape - **bold**,
//     `links: [{text, url}]` beside the words they sit on, and a point that holds links or sub-points
//     as {text, links, children}. A bold prefix is written as **Prefix:**, which the app reads in
//     points too, so `bold_prefix_until_colon` is never written.
const pageHtml = require("./pages.html");
const { checkText, checkHtml } = require("./pages.rules");

const LIST_KINDS = new Set(["bullets", "ordered_list"]);
const PLAIN_KINDS = new Set(["heading", "subheading"]);
const MAX_BLOCKS = 1000;
const MAX_HEADING = 300;
const MAX_POINTS = 100;
const MAX_SUB_POINTS = 30;
const RICH_MAX = 20000;
const EMPTY_TEXT = "Keep at least one block in the text. To hide the text, switch its section off instead.";

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const linksOf = (node, fallback) => (isObject(node) && Array.isArray(node.links) ? node.links : fallback);
const prefixOf = (node, fallback) => (isObject(node) && typeof node.bold_prefix_until_colon === "boolean" ? node.bold_prefix_until_colon : fallback);
const wordsOf = (node) => String((isObject(node) ? node.text : node) ?? "");

/**
 * A legal text from its page file, as the builder shows it: every block's words as the editor's HTML,
 * drawn the way the app draws them today (bold, links, a list's bold prefix).
 *
 * @param {Array<object>} fileBlocks - The text's blocks as the page file holds them.
 * @returns {Array<{type: string, text?: string, html?: string, items?: Array<{html: string, children: string[]}>}>} The builder's blocks.
 */
function editorBlocks(fileBlocks) {
  return (Array.isArray(fileBlocks) ? fileBlocks : []).filter(isObject).map((block) => {
    const links = linksOf(block, []);
    if (PLAIN_KINDS.has(block.type)) return { type: "heading", text: wordsOf(block) };
    if (!LIST_KINDS.has(block.type)) return { type: "paragraph", html: pageHtml.fromText(wordsOf(block), { bold: true, links }) };
    const listPrefix = block.bold_prefix_until_colon === true;
    const items = (Array.isArray(block.items) ? block.items : []).map((item) => {
      const itemLinks = linksOf(item, links);
      const children = isObject(item) && Array.isArray(item.children) ? item.children : [];
      return {
        html: pageHtml.fromText(wordsOf(item), { bold: true, boldPrefix: prefixOf(item, listPrefix), links: itemLinks }),
        children: children.map((child) => pageHtml.fromText(wordsOf(child), { bold: true, boldPrefix: prefixOf(child, listPrefix), links: linksOf(child, itemLinks) })),
      };
    });
    return { type: block.type, items };
  });
}

/**
 * A stored text (its HTML shape) as the builder shows it, so a saved text opens exactly as it was saved.
 *
 * @param {Array<object>} appBlocks - The `value` of a stored text change.
 * @returns {Array<object>} The builder's blocks.
 */
function editorBlocksFromApp(appBlocks) {
  return (Array.isArray(appBlocks) ? appBlocks : []).filter(isObject).map((block) => {
    if (block.type === "heading") return { type: "heading", text: wordsOf(block) };
    if (!LIST_KINDS.has(block.type)) return { type: "paragraph", html: wordsOf(block) };
    const items = (Array.isArray(block.items) ? block.items : []).map((item) => ({
      html: wordsOf(item),
      children: isObject(item) && Array.isArray(item.children) ? item.children.map(String) : [],
    }));
    return { type: block.type, items };
  });
}

/**
 * Checks one piece of long text (a paragraph, a point or a sub-point) and works out both its shapes.
 *
 * @param {*} raw - The HTML sent.
 * @param {string} label - How a message names it ("This paragraph").
 * @param {string} empty - The message when it holds no words.
 * @returns {{error?: string, html?: string, plain?: {text: string, links: Array}, cleaned?: boolean}} The problem, or the piece.
 */
function checkPiece(raw, label, empty) {
  const result = checkHtml({ label, required: false, max: RICH_MAX, rendering: { bold: true, boldPrefix: false, links: [] } }, typeof raw === "string" ? raw : "");
  if (result.error) return { error: result.error };
  if (!result.html) return { error: empty };
  return { html: result.html, plain: pageHtml.linkedText(result.html, { bold: true }), cleaned: result.cleaned };
}

/** A point's or sub-point's plain shape: its words alone, or {text, links, children} when it has more. */
const plainPoint = (plain, children = []) =>
  plain.links.length || children.length ? { text: plain.text, ...(plain.links.length ? { links: plain.links } : {}), ...(children.length ? { children } : {}) } : plain.text;

/**
 * Checks a legal text the builder sends and works out the two shapes that are stored.
 *
 * @param {*} entries - The builder's blocks.
 * @param {string} base - The text's path ("sections/<id>/data/blocks"), the start of every problem's key.
 * @returns {{errors: Object<string, string>, value: Array<object>, text: Array<object>, cleaned: boolean}}
 *   The problems, keyed by the text, block, point or sub-point they belong to (empty when none); the
 *   HTML shape; the plain shape; and whether cleaning took anything out.
 */
function checkBlocks(entries, base) {
  const errors = {};
  const value = [];
  const text = [];
  let cleaned = false;
  if (!Array.isArray(entries) || entries.length === 0) return { errors: { [base]: EMPTY_TEXT }, value, text, cleaned };
  if (entries.length > MAX_BLOCKS) return { errors: { [base]: `A text can have up to ${MAX_BLOCKS.toLocaleString("en-AU")} blocks.` }, value, text, cleaned };

  entries.forEach((entry, index) => {
    const at = `${base}/${index}`;
    const type = isObject(entry) ? entry.type : null;
    if (type === "heading") {
      const raw = typeof entry.text === "string" ? entry.text : "";
      if (!raw.trim()) {
        errors[at] = "Please enter the heading, or delete the block.";
        return;
      }
      const result = checkText({ label: "A heading", required: true, max: MAX_HEADING, allow_line_breaks: false }, raw);
      if (result.error) {
        errors[at] = result.error;
        return;
      }
      value.push({ type, text: result.value });
      text.push({ type, text: result.value });
    } else if (type === "paragraph") {
      const piece = checkPiece(entry.html, "This paragraph", "Please enter the paragraph, or delete the block.");
      if (piece.error) {
        errors[at] = piece.error;
        return;
      }
      cleaned = cleaned || piece.cleaned;
      value.push({ type, text: piece.html });
      text.push({ type, text: piece.plain.text, ...(piece.plain.links.length ? { links: piece.plain.links } : {}) });
    } else if (LIST_KINDS.has(type)) {
      const items = Array.isArray(entry.items) ? entry.items : [];
      if (!items.length) {
        errors[at] = "Keep at least one point in the list, or delete the list.";
        return;
      }
      if (items.length > MAX_POINTS) {
        errors[at] = `A list can have up to ${MAX_POINTS} points.`;
        return;
      }
      const htmlItems = [];
      const plainItems = [];
      items.forEach((item, itemIndex) => {
        const itemAt = `${at}/items/${itemIndex}`;
        const piece = checkPiece(isObject(item) ? item.html : item, "This point", "Please enter the point, or delete it.");
        if (piece.error) errors[itemAt] = piece.error;
        const children = isObject(item) && Array.isArray(item.children) ? item.children : [];
        if (children.length > MAX_SUB_POINTS) {
          errors[itemAt] = `A point can have up to ${MAX_SUB_POINTS} sub-points.`;
          return;
        }
        const htmlChildren = [];
        const plainChildren = [];
        children.forEach((child, childIndex) => {
          const sub = checkPiece(child, "This sub-point", "Please enter the sub-point, or delete it.");
          if (sub.error) {
            errors[`${itemAt}/children/${childIndex}`] = sub.error;
            return;
          }
          cleaned = cleaned || sub.cleaned;
          htmlChildren.push(sub.html);
          plainChildren.push(plainPoint(sub.plain));
        });
        if (piece.error) return;
        cleaned = cleaned || piece.cleaned;
        htmlItems.push(htmlChildren.length ? { text: piece.html, children: htmlChildren } : piece.html);
        plainItems.push(plainPoint(piece.plain, plainChildren));
      });
      value.push({ type, items: htmlItems });
      text.push({ type, items: plainItems });
    } else {
      errors[at] = "This block can't be used here. Choose a heading, a paragraph, a bullet list or a numbered list.";
    }
  });
  return { errors, value, text, cleaned };
}

module.exports = { editorBlocks, editorBlocksFromApp, checkBlocks, MAX_BLOCKS };
