// Page builder P1.3 (owner's go, 9 December 2026): the rules for what is kept in dtm_page.content.
// A page's content (and a header's, a component's, a screen's words) is one JSON text in that
// LONGTEXT column, always in one canonical form: every object's keys sorted, no spaces. So the same
// page always has the same text and the same SHA-256 (content_hash), and a restore can be proved
// exact. Limits, from design section 9.3: 12 MB of JSON for one page, with a warning from 2 MB; up
// to 500 sections; up to 2,000 blocks in one section, blocks inside blocks counted too; up to 12
// levels of blocks inside blocks; up to 4 MB for one section. A value over a limit is refused with
// the limit named and is never cut short: the server is not in strict mode, so MySQL itself would
// cut a long value without an error.
// Only two names of the content are read here: a page's `sections` (a list) and each section's and
// block's `blocks` (a list). The rest of a block's shape belongs to the app's blocks (Phase 3).
// A page too large for one request is sent in parts: joinParts() puts them back in order and checks
// them against the size and SHA-256 the sender gave before anything is kept.
const crypto = require("node:crypto");

const MB = 1024 * 1024;
const MAX_BYTES = 12 * MB;
const WARN_BYTES = 2 * MB;
const MAX_SECTIONS = 500;
const MAX_BLOCKS_PER_SECTION = 2000;
const MAX_DEPTH = 12;
const MAX_SECTION_BYTES = 4 * MB;
/* One part of a page sent in parts: well inside the builder endpoints' 8 MB request limit. */
const PART_BYTES = 4 * MB;
const MAX_PARTS = 200;
/* Refused before it can exhaust the stack; a page with 12 levels of blocks is about 30 levels of JSON. */
const MAX_JSON_DEPTH = 256;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const WARNING = "This page is very large: split it into two.";

/** A value that cannot be kept, with the code the caller answers with. */
class ContentError extends Error {
  /**
   * @param {string} code - The reason, such as "not_json".
   * @param {string} message - What to tell the admin.
   */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const bytesOf = (text) => Buffer.byteLength(text, "utf8");
const fail = (code, message) => ({ ok: false, code, message });
/* Megabytes rounded up to two places, so a size over a limit never reads as the limit itself. */
const megabytes = (bytes) => String(Math.ceil((bytes / MB) * 100) / 100);
const tooLarge = (bytes) => fail("too_large", `This page is too large to save: it is ${megabytes(bytes)} MB, and the limit is 12 MB. Split it into two pages.`);

/**
 * The SHA-256 of a text's UTF-8 bytes, as kept in content_hash.
 *
 * @param {string} text - The text.
 * @returns {string} 64 lowercase hex characters.
 */
const hashOf = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");

/**
 * Whether a value is plain data: an object made by JSON.parse or an object literal.
 *
 * @param {*} value - Any value.
 * @returns {boolean} True for a plain object (not an array, a date, a map or a class instance).
 */
function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && Object.getOwnPropertySymbols(value).length === 0;
}

/**
 * Writes one value in the canonical form.
 *
 * @param {*} value - The value.
 * @param {number} depth - How deep it sits.
 * @param {string} path - Where it sits, for the message.
 * @returns {string} Its canonical JSON.
 * @throws {ContentError} When it is not plain JSON data or is nested too deeply.
 */
function write(value, depth, path) {
  if (depth > MAX_JSON_DEPTH) throw new ContentError("not_json", `The content can't be saved: it is nested more than ${MAX_JSON_DEPTH} levels deep.`);
  if (value === null) return "null";
  const refuse = (what) => new ContentError("not_json", `The content can't be saved: ${path} is ${what}.`);
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw refuse("a number JSON cannot hold");
      return JSON.stringify(value);
    case "object":
      if (Array.isArray(value)) {
        const items = [];
        for (let i = 0; i < value.length; i += 1) items.push(write(value[i], depth + 1, `${path}[${i}]`));
        return `[${items.join(",")}]`;
      }
      if (!isPlainObject(value)) throw refuse("an object that is not plain data");
      return `{${Object.keys(value)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${write(value[key], depth + 1, `${path}.${key}`)}`)
        .join(",")}}`;
    default:
      throw refuse(`a ${typeof value}`);
  }
}

/**
 * The canonical JSON of a value: every object's keys sorted by their UTF-16 code units, no spaces,
 * numbers and strings written as JSON.stringify writes them (the form RFC 8785 describes).
 *
 * @param {*} value - Plain JSON data.
 * @returns {string} The canonical text.
 * @throws {ContentError} With code "not_json" for anything JSON cannot hold (undefined, a function,
 *   a symbol, a bigint, NaN, Infinity, a date, a map, a class instance), which JSON.stringify would
 *   drop or change without a word.
 */
const canonicalJson = (value) => write(value, 0, "the content");

/**
 * The number of blocks in a list of blocks and how many levels deep they go.
 *
 * @param {*} blocks - A section's or a block's `blocks`.
 * @param {number} level - The level these blocks are at (a section's own blocks are level 1).
 * @returns {{blocks: number, depth: number}} The count, blocks inside blocks included, and the deepest level.
 */
function countBlocks(blocks, level) {
  if (!Array.isArray(blocks) || blocks.length === 0) return { blocks: 0, depth: 0 };
  let total = 0;
  let depth = level;
  for (const block of blocks) {
    const inner = countBlocks(block && block.blocks, level + 1);
    total += 1 + inner.blocks;
    depth = Math.max(depth, inner.depth);
    // Deeper than allowed is refused whatever the count, so there is no need to read further.
    if (depth > MAX_DEPTH) break;
  }
  return { blocks: total, depth };
}

/**
 * The first section or block limit a page goes over, if any.
 *
 * @param {*} value - The page's content.
 * @returns {({ok: false, code: string, message: string}|null)} The refusal, or null.
 */
function structureProblem(value) {
  if (!isPlainObject(value) || !Array.isArray(value.sections)) return null;
  const { sections } = value;
  if (sections.length > MAX_SECTIONS) return fail("too_many_sections", `This page has ${sections.length} sections; a page can have up to ${MAX_SECTIONS}. Move some sections to another page.`);
  for (let i = 0; i < sections.length; i += 1) {
    const section = sections[i];
    const counted = countBlocks(section && section.blocks, 1);
    if (counted.depth > MAX_DEPTH) return fail("too_deep", `Section ${i + 1} has blocks inside blocks ${counted.depth} levels deep; up to ${MAX_DEPTH} levels are allowed.`);
    if (counted.blocks > MAX_BLOCKS_PER_SECTION) return fail("too_many_blocks", `Section ${i + 1} has ${counted.blocks.toLocaleString("en-AU")} blocks; a section can have up to 2,000. Split it into two sections.`);
    const bytes = bytesOf(canonicalJson(section));
    if (bytes > MAX_SECTION_BYTES) return fail("section_too_large", `Section ${i + 1} is ${megabytes(bytes)} MB; a section can be up to 4 MB. Split it into two sections.`);
  }
  return null;
}

/**
 * Makes a value ready to keep: its canonical text, size and SHA-256, after every limit is checked.
 *
 * @param {*} value - The content, as plain JSON data.
 * @returns {({ok: true, text: string, bytes: number, hash: string, warning: (string|null)}|{ok: false, code: string, message: string})}
 *   What to write into content, content_bytes and content_hash (with the 2 MB warning, if any), or
 *   the refusal: not_json, too_large, too_many_sections, too_many_blocks, too_deep or section_too_large.
 */
function prepareContent(value) {
  let text;
  try {
    text = canonicalJson(value);
  } catch (error) {
    if (error instanceof ContentError) return fail(error.code, error.message);
    throw error;
  }
  const bytes = bytesOf(text);
  if (bytes > MAX_BYTES) return tooLarge(bytes);
  const problem = structureProblem(value);
  if (problem) return problem;
  return { ok: true, text, bytes, hash: hashOf(text), warning: bytes >= WARN_BYTES ? WARNING : null };
}

/**
 * Puts a page sent in parts back together, checks it against what the sender said it is, and makes
 * it ready to keep. Nothing is kept unless every part has arrived and the whole matches.
 *
 * @param {Array<{index: number, text: string}>} parts - The parts, in any order (index from 0).
 * @param {{total: number, bytes: number, hash: string}} expected - The number of parts, and the size
 *   in UTF-8 bytes and SHA-256 of the whole text as sent.
 * @returns {object} prepareContent()'s answer, with `value` (the parsed page) when it is ok; or the
 *   refusal: parts_invalid, parts_incomplete, parts_damaged, too_large or not_json.
 */
function joinParts(parts, expected) {
  const { total, bytes, hash } = expected || {};
  if (!Number.isInteger(total) || total < 1 || total > MAX_PARTS) return fail("parts_invalid", `A page can be sent in 1 to ${MAX_PARTS} parts.`);
  if (!Number.isInteger(bytes) || bytes < 1) return fail("parts_invalid", "The page's size was not sent.");
  if (bytes > MAX_BYTES) return tooLarge(bytes);
  if (typeof hash !== "string" || !HASH_PATTERN.test(hash)) return fail("parts_invalid", "The page's fingerprint (SHA-256) was not sent.");
  if (!Array.isArray(parts)) return fail("parts_invalid", "The parts were not sent as a list.");
  const texts = Array.from({ length: total }, () => null);
  for (const part of parts) {
    if (!part || !Number.isInteger(part.index) || part.index < 0 || part.index >= total || typeof part.text !== "string") return fail("parts_invalid", "A part has no place in the page, or no text.");
    if (texts[part.index] !== null) return fail("parts_invalid", `Part ${part.index + 1} was sent twice.`);
    if (bytesOf(part.text) > PART_BYTES) return fail("parts_invalid", `Part ${part.index + 1} is larger than 4 MB.`);
    texts[part.index] = part.text;
  }
  const arrived = texts.filter((text) => text !== null).length;
  if (arrived < total) return fail("parts_incomplete", `The page arrived in ${arrived} of ${total} parts; send the missing parts again.`);
  const joined = texts.join("");
  if (bytesOf(joined) !== bytes || hashOf(joined) !== hash) return fail("parts_damaged", "The page's parts don't match the size and fingerprint that were sent; send them again.");
  let value;
  try {
    value = JSON.parse(joined);
  } catch {
    return fail("not_json", "The page's parts don't make valid JSON.");
  }
  const prepared = prepareContent(value);
  return prepared.ok ? { ...prepared, value } : prepared;
}

/**
 * Whether stored content is still exactly what was saved: its size and SHA-256 match the row's.
 * A version that fails this is never restored or published.
 *
 * @param {({content: (string|Buffer|null), content_bytes: number, content_hash: (string|null)}|null)} row - A dtm_page row.
 * @returns {boolean} True only when the text matches both.
 */
function verifyStored(row) {
  if (!row) return false;
  const raw = row.content;
  const text = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : null;
  if (text === null) return false;
  return bytesOf(text) === Number(row.content_bytes) && hashOf(text) === row.content_hash;
}

module.exports = {
  MAX_BYTES,
  WARN_BYTES,
  MAX_SECTIONS,
  MAX_BLOCKS_PER_SECTION,
  MAX_DEPTH,
  MAX_SECTION_BYTES,
  PART_BYTES,
  MAX_PARTS,
  ContentError,
  canonicalJson,
  hashOf,
  prepareContent,
  joinParts,
  verifyStored,
};
