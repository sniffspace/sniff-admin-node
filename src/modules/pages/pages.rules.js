// Page manager - the rules every word an admin writes must meet, wherever it sits on a page: a single
// field, a card in a list, or a block of a legal text (pages.content.js, pages.lists.js,
// pages.blocks.js all use these, so a word is checked the same way everywhere).
const pageHtml = require("./pages.html");

/* The {{SETTINGS}} sniff-node fills in when it serves a page. */
const KNOWN_PLACEHOLDERS = Object.freeze(["SUPPORT_EMAIL", "SUPPORT_URL", "FAQ_URL", "FRONTEND_BASE_URL", "CURRENCY"]);

const lowerFirst = (text) => text.charAt(0).toLowerCase() + text.slice(1);
/** "the title", but "paragraph 2" - a numbered label needs no article. */
const theLabel = (label) => (/\d/.test(label) ? lowerFirst(label) : `the ${lowerFirst(label)}`);

/**
 * Checks new plain words for a field.
 *
 * @param {{label: string, required?: boolean, max: number, allow_line_breaks?: boolean, empty?: string}} field -
 *   The field: `empty` is the message when required words are missing (a list entry says "or delete the card").
 * @param {*} raw - The value sent.
 * @returns {{error?: string, value?: string}} The problem, or the words to store.
 */
function checkText(field, raw) {
  const label = field.label;
  if (typeof raw !== "string") return { error: `Please enter ${theLabel(label)}.` };
  const value = raw.replace(/\r\n?/g, "\n").trim();
  if (!value) return field.required ? { error: field.empty || `Please enter ${theLabel(label)}. To hide it, switch its section off instead.` } : { value };
  if (value.length > field.max) return { error: `${label} can be up to ${field.max} characters.` };
  if (value.includes("\n") && !field.allow_line_breaks) return { error: `${label} must stay on one line.` };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0009\u000B-\u001F\u007F]/.test(value)) return { error: `${label} has a character that can't be shown. Please type it again.` };
  if (/[<>]/.test(value)) return { error: `${label} can't contain < or >.` };
  return placeholderError(label, value) || { value };
}

/** The problem with the {{SETTINGS}} in some words (or in a link's address), or null. */
function placeholderError(label, value) {
  for (const match of value.matchAll(/\{\{([^{}]*)\}\}/g)) {
    if (!KNOWN_PLACEHOLDERS.includes(match[1])) return { error: `${label} has {{${match[1]}}}, which isn't one of the site's settings. Use one of: ${KNOWN_PLACEHOLDERS.map((k) => `{{${k}}}`).join(", ")}.` };
  }
  if (/\{\{|\}\}/.test(value.replace(/\{\{[A-Z0-9_]+\}\}/g, ""))) return { error: `${label} has {{ or }} that isn't a complete setting. Write a setting as {{SUPPORT_EMAIL}}.` };
  return null;
}

/**
 * Checks a new value for a long text (HTML) field: cleans it, and works out the plain words kept for
 * apps that cannot show HTML. Plain words sent instead of HTML are taken as words.
 *
 * @param {object} field - The field from inventory().
 * @param {*} raw - The value sent.
 * @returns {{error?: string, html?: string, text?: string, cleaned?: boolean}} The problem, or the value to store.
 */
function checkHtml(field, raw) {
  const label = field.label;
  if (typeof raw !== "string") return { error: `Please enter ${theLabel(label)}.` };
  // Tabs and line breaks are only spacing in HTML; any other control character is not a character a reader can see.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(raw)) return { error: `${label} has a character that can't be shown. Please type it again.` };
  const { html, cleaned } = pageHtml.isHtml(raw) ? pageHtml.clean(raw) : { html: pageHtml.fromText(raw.trim(), field.rendering), cleaned: false };
  if (pageHtml.isEmpty(html)) return field.required ? { error: field.empty || `Please enter ${theLabel(label)}. To hide it, switch its section off instead.` } : { html: "", text: "", cleaned };
  if (html.length > field.max) return { error: `${label} can be up to ${field.max.toLocaleString("en-AU")} characters, including its formatting.` };
  const bad = placeholderError(label, html);
  if (bad) return bad;
  return { html, text: pageHtml.toText(html, field.rendering), cleaned };
}

/**
 * Normalises supported YouTube watch and share links to a single video URL.
 *
 * @param {string} value - A public HTTPS video address.
 * @returns {string} A canonical watch URL, or an empty string for other destinations.
 */
function videoAddress(value) {
  if (!/^https:\/\//i.test(value) || /[\s\\<>"']/.test(value)) return "";
  try {
    const url = new URL(value);
    if (url.port || url.username || url.password) return "";
    const host = url.hostname.replace(/^(?:www|m)\./, "");
    const path = url.pathname.replace(/\/$/, "");
    let id;
    if (host === "youtu.be") id = path.slice(1);
    else if (host === "youtube.com" && path === "/watch" && url.searchParams.getAll("v").length === 1) id = url.searchParams.get("v");
    else if (host === "youtube.com") id = /^\/(?:embed|shorts|live)\/([^/]+)$/.exec(path)?.[1];
    else if (host === "youtube-nocookie.com") id = /^\/embed\/([^/]+)$/.exec(path)?.[1];
    return id && /^[\w-]{11}$/.test(id) ? "https://www.youtube.com/watch?v=" + id : "";
  } catch {
    return "";
  }
}

const BAD_LINK = "A link address must start with https://, http://, mailto:, tel: or / (a page of this site).";

/**
 * Checks a link's address: a web address, an email or phone link, or a page of this site. Nothing
 * that runs (javascript:, data:) and nothing a browser would read as another site ("//", or a backslash).
 *
 * @param {{required?: boolean, max: number, empty?: string}} field - The field.
 * @param {*} raw - The address sent.
 * @returns {{error?: string, value?: string}} The problem, or the address to store.
 */
function checkLink(field, raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return field.required ? { error: field.empty || "Please enter the link address." } : { value };
  if (value.length > field.max) return { error: `A link address can be up to ${field.max} characters.` };
  if (field.key === "youtube_url") {
    const address = videoAddress(value);
    return address ? { value: address } : { error: "Enter a link to a YouTube video, such as https://youtu.be/8FPianrBP3o." };
  }
  if (field.key === "route" || /\/(?:route|button_url)$/.test(field.path ?? "")) {
    return require("../builder/builder.blocks").safeLink(value) && !/[<>"'`]/.test(value)
      ? { value } : { error: "Use a page starting with /, an https:// link, #section, mailto: or tel:." };
  }
  // eslint-disable-next-line no-control-regex
  if (/[\s<>"'`\\\u0000-\u001F\u007F]/.test(value) || !/^(?:https?:\/\/[^/]|mailto:[^/]|tel:[^/]|\/(?!\/))/i.test(value)) return { error: BAD_LINK };
  return placeholderError("A link address", value) || { value };
}

module.exports = { KNOWN_PLACEHOLDERS, lowerFirst, theLabel, checkText, checkHtml, checkLink, placeholderError };
