// Page builder - what a request may hold. The content itself is checked by the modules behind the
// routes: its form and size by builder.content.js, and each block by the block checker (P2.2).
const Joi = require("joi");
const { listQuerySchema } = require("../../helpers/pagination.helper");
const { KINDS } = require("./builder.versions");
const { isBuilderAddress } = require("./builder.address");
const { MAX_BYTES, PART_BYTES, MAX_PARTS } = require("./builder.content");
const { SORTS: REDIRECT_SORTS } = require("./builder.redirects");
const { SORTS: LIBRARY_SORTS, KINDS: LIBRARY_KINDS } = require("./builder.library");
const { SORTS: MEDIA_SORTS } = require("./builder.media");

const WALL = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
/* "none" before there is a draft; "<version>.<revision>" of the draft the editor holds. */
const draftToken = Joi.string()
  .pattern(/^(?:none|\d{1,9}\.\d{1,9})$/)
  .required()
  .messages({ "string.pattern.base": "This draft's marker is not valid. Open the page again.", "any.required": "This draft's marker is missing. Open the page again.", "string.base": "This draft's marker is not valid. Open the page again.", "string.empty": "This draft's marker is missing. Open the page again." });
const version = Joi.number().integer().min(1).max(999999999).required().messages({ "number.base": "Choose a version.", "number.integer": "Choose a version.", "number.min": "Choose a version.", "number.max": "Choose a version.", "any.required": "Choose a version." });
/* The fields a draft save carries besides its content (PUT draft, and finishing a save sent in parts). */
const note = Joi.string().trim().max(255).pattern(/^[^<>]*$/).allow("").default("").messages({ "string.max": "The note can be up to 255 characters.", "string.pattern.base": "The note can't contain < or >.", "string.base": "The note must be text." });
/* Used only when this save makes the entry: the name shown in the admin and, for a page, its address without the leading slash. */
const name = Joi.string().trim().min(1).max(500).pattern(/^[^<>]*$/).messages({ "string.max": "The name can be up to 500 characters.", "string.pattern.base": "The name can't contain < or >.", "string.empty": "Enter a name.", "string.base": "The name must be text." });
const slug = Joi.string()
  .max(500)
  .pattern(/^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)*$/)
  .allow("")
  .messages({ "string.max": "The address can be up to 500 characters.", "string.pattern.base": "The address can use small letters, numbers and hyphens, with / between parts and none at the start.", "string.base": "The address must be text." });
const entryKeys = {
  kind: Joi.string().valid(...KINDS).required().messages({ "any.only": "That is not something the page builder keeps.", "any.required": "That is not something the page builder keeps." }),
  key: Joi.string().pattern(/^[a-z0-9_-]{1,100}$/).required().messages({ "string.pattern.base": "That name is not valid: use small letters, numbers, hyphens and underscores (up to 100).", "any.required": "That name is not valid." }),
};
/* P2.1f: the library. A name is what an admin reads and its key is made from it (7.1), so it is the NAME tier with
   numbers and starts with a letter; a key can never be empty. */
const KIND_CHOICE = "Choose a component, a template or a Saved section.";
const NAME_NEEDED = "Give it a name.";
const libraryKind = Joi.string().valid(...LIBRARY_KINDS).required().messages({ "any.only": KIND_CHOICE, "any.required": KIND_CHOICE, "string.empty": KIND_CHOICE, "string.base": KIND_CHOICE });
const libraryName = Joi.string()
  .normalize("NFC")
  .trim()
  .min(2)
  .max(50)
  .pattern(/^[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ0-9 '’-]*$/)
  .required()
  .messages({
    "any.required": NAME_NEEDED,
    "string.empty": NAME_NEEDED,
    "string.base": NAME_NEEDED,
    "string.min": "The name needs at least 2 characters.",
    "string.max": "The name can be up to 50 characters.",
    "string.pattern.base": "The name can only use letters, numbers, spaces, ' and -, and starts with a letter.",
  });
const libraryDescription = Joi.string().trim().max(300).pattern(/^[^<>]*$/).allow("").default("").messages({ "string.max": "The description can be up to 300 characters.", "string.pattern.base": "The description can't contain < or >.", "string.base": "The description must be text." });
/* P2.1g: a media file's description (its alt text) and title - plain text, like a library description. */
const mediaText = (max, label) =>
  Joi.string().trim().max(max).pattern(/^[^<>]*$/).allow("").messages({ "string.base": `The ${label} must be text.`, "string.max": `The ${label} can be up to ${max} characters.`, "string.pattern.base": `The ${label} can't contain < or >.` });
const NO_MEDIA = "That file can't be found in the media library.";
/* P2.1b: a save sent in parts - its id, and a part's place in it. */
const upload = Joi.string().pattern(/^[0-9a-f]{32}$/).required().messages({ "string.pattern.base": "This save's id is not valid. Save the page again.", "any.required": "This save's id is missing. Save the page again.", "string.base": "This save's id is not valid. Save the page again." });
const partIndex = Joi.number().integer().min(0).max(MAX_PARTS - 1).required().messages({ "number.base": "Say which part this is.", "number.integer": "Say which part this is.", "number.min": "Say which part this is.", "number.max": `A page can be sent in up to ${MAX_PARTS} parts.`, "any.required": "Say which part this is." });
const moment = (label) => Joi.string().pattern(WALL).required().messages({ "string.pattern.base": `${label} as a date and time, for example 2026-12-25 09:00:00 (Sydney time).`, "any.required": `${label} (Sydney time).`, "string.base": `${label} as a date and time (Sydney time).`, "string.empty": `${label} (Sydney time).` });

/* P2.1e: redirects. An old address is a URL path (RFC 3986 characters, % with two hex digits) after one /, so no
   space, ?, # or quote - sniff-node matches it as the address asked for. A target is a site address, which may
   carry a query and a fragment, or an https link to another site. */
const URL_PATH = "(?:[A-Za-z0-9\\-._~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2})";
const OLD_ADDRESS = new RegExp(`^/(?!/)${URL_PATH}+$`);
const SITE_ADDRESS = new RegExp(`^/(?!/)(?:${URL_PATH}|[?#])*$`);
const LINK_CHARS = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?#[\]]|%[0-9A-Fa-f]{2})+$/;
/**
 * Whether a redirect may send visitors to this address.
 *
 * @param {string} value - The address it goes to.
 * @returns {boolean} True for a site address, or an https link with a host and no user name or password.
 */
const isRedirectTarget = (value) => {
  if (SITE_ADDRESS.test(value)) return true;
  if (!/^https:\/\/[^/]/i.test(value) || !LINK_CHARS.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
};
const FROM_FORM = "Write the old address as it comes after the website's name, starting with one /, for example /Old_Page.php (no spaces, ? or #).";
const TO_FORM = "Write the address it goes to, starting with one /, or a full link starting with https://.";
const STATUS = "Choose 301 (moved for good) or 302 (moved for now).";
const redirect = Joi.object({
  from_path: Joi.string()
    .invalid("/")
    .max(255)
    .pattern(OLD_ADDRESS)
    .required()
    .messages({ "any.required": "Enter the old address, starting with /.", "string.empty": "Enter the old address, starting with /.", "string.base": "Enter the old address, starting with /.", "any.invalid": "That is the home page's address: a redirect needs another one.", "string.max": "The old address can be up to 255 characters.", "string.pattern.base": FROM_FORM }),
  to_page: Joi.string().pattern(/^[a-z0-9_-]{1,100}$/).messages({ "string.pattern.base": "Choose a page.", "string.empty": "Choose a page.", "string.base": "Choose a page." }),
  to_path: Joi.string()
    .max(500)
    .custom((value, helpers) => (isRedirectTarget(value) ? value : helpers.error("any.invalid")))
    .messages({ "string.max": "The address it goes to can be up to 500 characters.", "any.invalid": TO_FORM, "string.empty": TO_FORM, "string.base": TO_FORM }),
  status_code: Joi.number().valid(301, 302).default(301).messages({ "any.only": STATUS, "number.base": STATUS }),
})
  .xor("to_page", "to_path")
  .messages({ "object.missing": "Choose where it goes: a page or an address.", "object.xor": "Choose where it goes: a page or an address, not both." });
const NO_REDIRECT = "That redirect can't be found.";

module.exports = {
  canvasParts: Joi.object({
    key: Joi.string().pattern(/^[a-z0-9_-]{1,100}$/).required(),
    saved: Joi.string().allow("").max(5049).pattern(/^[a-z0-9_-]{1,100}(,[a-z0-9_-]{1,100}){0,49}$/).default(""),
  }),
  createPage: Joi.object({
    name: name.max(150).required().messages({ "string.max": "The name can be up to 150 characters.", "any.required": "Enter a page name." }),
    slug: Joi.string().max(100).custom((value, helpers) => isBuilderAddress(value) ? value : helpers.error("any.invalid")).required().messages({
      "string.max": "The address can be up to 100 characters.", "any.invalid": "Choose an unused address with lower-case letters, numbers and hyphens. Use a slash between parts.",
      "any.required": "Enter a page address.", "string.empty": "Enter a page address.",
    }),
  }),
  pageList: listQuerySchema(["name", "slug", "state"]),
  entry: Joi.object(entryKeys),
  redirect,
  redirectParams: Joi.object({
    id: Joi.number().integer().min(1).max(Number.MAX_SAFE_INTEGER).required().messages({ "number.base": NO_REDIRECT, "number.integer": NO_REDIRECT, "number.min": NO_REDIRECT, "number.max": NO_REDIRECT, "number.unsafe": NO_REDIRECT, "any.required": NO_REDIRECT }),
  }),
  redirectList: listQuerySchema(Object.keys(REDIRECT_SORTS)).keys({
    state: Joi.string().valid("active", "bin", "all").messages({ "any.only": "Show the redirects in use, in the bin or all.", "string.base": "Show the redirects in use, in the bin or all." }),
    status_code: Joi.number().valid(301, 302).messages({ "any.only": "Choose 301 or 302.", "number.base": "Choose 301 or 302." }),
    created_from: Joi.string().valid("manual", "automatic", "imported").messages({ "any.only": "Choose manual, automatic or imported.", "string.base": "Choose manual, automatic or imported." }),
  }),
  draft: Joi.object({
    draft_token: draftToken,
    note,
    /* The whole page (or header, component, words) as one JSON object. */
    content: Joi.object().unknown(true).required().messages({ "any.required": "Send the content.", "object.base": "Send the content as one JSON object." }),
    name,
    slug,
  }),
  /* P2.1d: a preview link is made for a page only (design 17). */
  previewParams: Joi.object({
    kind: Joi.string().valid("page").required().messages({ "any.only": "Only a page can be previewed on its own.", "any.required": "Only a page can be previewed on its own.", "string.base": "Only a page can be previewed on its own." }),
    key: entryKeys.key,
  }),
  /* P2.1c: one version, and two versions compared. */
  versionParams: Joi.object({ ...entryKeys, version }),
  compare: Joi.object({ from: version, to: version.invalid(Joi.ref("from")).messages({ "any.invalid": "Choose two different versions." }) }),
  /* P2.1b (LG5): a page too large for one request - what it will be, each part, and the save at the end. */
  uploadParams: Joi.object({ ...entryKeys, upload }),
  partParams: Joi.object({ ...entryKeys, upload, index: partIndex }),
  partsStart: Joi.object({
    parts: Joi.number().integer().min(1).max(MAX_PARTS).required().messages({ "number.base": `Say how many parts: 1 to ${MAX_PARTS}.`, "number.integer": `Say how many parts: 1 to ${MAX_PARTS}.`, "number.min": `Say how many parts: 1 to ${MAX_PARTS}.`, "number.max": `A page can be sent in up to ${MAX_PARTS} parts.`, "any.required": `Say how many parts: 1 to ${MAX_PARTS}.` }),
    bytes: Joi.number().integer().min(1).max(MAX_BYTES).required().messages({ "number.base": "Say how large the page is, in bytes.", "number.integer": "Say how large the page is, in bytes.", "number.min": "Say how large the page is, in bytes.", "number.max": "A page can be up to 12 MB.", "any.required": "Say how large the page is, in bytes." }),
    hash: Joi.string().pattern(/^[0-9a-f]{64}$/).required().messages({ "string.pattern.base": "Send the page's fingerprint: its SHA-256 in 64 small letters and numbers.", "any.required": "Send the page's fingerprint (SHA-256).", "string.base": "Send the page's fingerprint (SHA-256)." }),
  }),
  part: Joi.object({
    text: Joi.string().min(1).max(PART_BYTES).required().messages({ "string.base": "Send the part as text.", "string.empty": "A part can't be empty.", "string.min": "A part can't be empty.", "string.max": "A part can be up to 4 MB.", "any.required": "Send the part." }),
  }),
  finish: Joi.object({ draft_token: draftToken, note, name, slug }),
  token: Joi.object({ draft_token: draftToken }),
  schedule: Joi.object({ draft_token: draftToken, publish_at: moment("Choose when to publish") }),
  cancel: Joi.object({ version }),
  restore: Joi.object({ draft_token: draftToken, version }),
  liveAt: Joi.object({ at: moment("Give the moment") }),
  versions: listQuerySchema([]),
  none: Joi.object({}),
  libraryParams: Joi.object({ kind: libraryKind }),
  libraryEntryParams: Joi.object({ kind: libraryKind, key: entryKeys.key }),
  pageKey:Joi.object({key:entryKeys.key}),
  publishCheck: Joi.object({
    links: Joi.array().max(200).items(Joi.string().max(2000).messages({ "string.base": "Each link must be text.", "string.empty": "A link can't be empty.", "string.max": "A link can be up to 2,000 characters." })).required()
      .messages({ "any.required": "Send the page's links.", "array.base": "Send the page's links as a list.", "array.max": "Up to 200 links can be checked at a time." }),
  }),
  deletePermanently: Joi.object({
    confirm: Joi.boolean().strict().valid(true).required(),
    page_id: Joi.number().integer().positive().max(2147483647).required(),
    trashed_at: moment("Check when the page was moved to Trash"),
    draft_token: draftToken,
    live_version: Joi.number().integer().min(0).max(999999999).required(),
  }),
  unpublishPage: Joi.object({ draft_token: draftToken, live_version: Joi.number().integer().min(1).max(999999999).required() }),
  pageLocation:Joi.object({in_bin:Joi.boolean().strict().required(),draft_token:draftToken,live_version:Joi.number().integer().min(0).required()}),
  libraryCreate: Joi.object({ name: libraryName, description: libraryDescription, content: Joi.object().unknown(true) }),
  libraryEntry: Joi.object({ name: libraryName, description: libraryDescription }),
  mediaParams: Joi.object({
    id: Joi.number().integer().min(1).max(Number.MAX_SAFE_INTEGER).required().messages({ "number.base": NO_MEDIA, "number.integer": NO_MEDIA, "number.min": NO_MEDIA, "number.max": NO_MEDIA, "number.unsafe": NO_MEDIA, "any.required": NO_MEDIA }),
  }),
  mediaDetails: Joi.object({ alt_text: mediaText(255, "description").default(""), title: mediaText(150, "title").default("") }),
  mediaChange: Joi.object({ alt_text: mediaText(255, "description"), title: mediaText(150, "title") }).min(1).messages({ "object.min": "Send a description, a title or both." }),
  mediaList: listQuerySchema(Object.keys(MEDIA_SORTS)).keys({
    state: Joi.string().valid("active", "hidden", "all").messages({ "any.only": "Show the files in the library, the hidden ones or both.", "string.base": "Show the files in the library, the hidden ones or both." }),
    type: Joi.string().valid("picture", "pdf").messages({ "any.only": "Choose pictures or PDFs.", "string.base": "Choose pictures or PDFs." }),
  }),
  libraryList: listQuerySchema(Object.keys(LIBRARY_SORTS)).keys({
    state: Joi.string().valid("active", "bin", "all").messages({ "any.only": "Show what is in the library, in the bin or both.", "string.base": "Show what is in the library, in the bin or both." }),
  }),
};
