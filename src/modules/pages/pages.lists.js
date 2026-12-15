// Page manager - the lists of a page an admin changes whole in the builder (owner, 8 Dec 2026: "pura
// content change karna hai naa ki title only"): cards, rows, steps, team members, lists of
// paragraphs, and a legal text's blocks (pages.blocks.js).
//
// A list is offered as ONE field. Its entries can be changed, added (copied from an entry it
// already has), deleted and moved; nothing inside a list is a field of its own, so moving an entry
// never shifts another change. A changed list is stored as one change:
//   {path, format: "list", value, text, origins, was}
// `value` is the list as an app that reads HTML gets it, `text` the same list in plain words for
// every other app, `origins` the entry of the page file each entry came from (what the editor does
// not know about an entry is kept from it), and `was` the fingerprint of the file's list: sniff-node
// lays the change only while the file still holds that list.
//
// Not offered: News Room items (the app reads them from the Media module), option lists such as the
// brochure form's states, and any list whose key is not named here. The brochure cards keep their
// number and order (every card downloads the brochure the app decides); their words and pictures change.
const pageHtml = require("./pages.html");
const blocks = require("./pages.blocks");
const { checkText, checkHtml, checkLink, theLabel } = require("./pages.rules");
const { TEXT_LABELS, PICTURE_LABELS, LINK_LABELS, MAX_LINK, SIZED_BY_PICTURE, LOCKED_PICTURE, UPLOADED_PICTURE, HTML_KEYS, RICH_MAX, limitOf } = require("./pages.keys");

/* Lists of things (objects), by key: what the list and one entry are called. */
const OBJECT_LISTS = Object.freeze({ cards: ["Cards", "Card"], rows: ["Rows", "Row"], steps: ["Steps", "Step"], members: ["Team members", "Member"], profiles: ["Profiles", "Profile"] });
/* Lists of paragraphs (strings), by key. */
const PARAGRAPH_LISTS = Object.freeze({ body: ["Paragraphs", "Paragraph"] });
/* Lists whose entries stay as many, and in the order, the app expects: "<section id>/<key>". */
const FIXED_LISTS = new Set(["brochure_download_section/cards"]);
const BLOCK_NAMES = Object.freeze({ heading: "Heading", paragraph: "Paragraph", bullets: "Bullet list", ordered_list: "Numbered list" });
const { isLibraryPicture } = require("./pages.pictures");
const MAX_ENTRIES = 24;
const MAX_PARAGRAPHS = 20;
const NO_UPLOAD = "That picture was not uploaded here. Please upload it again.";
const LOCKED = "This picture can't be changed without an app release.";

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const filled = (value) => typeof value === "string" && value.trim() !== "";
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const lower = (text) => text.toLowerCase();
/** The paragraphs of a row's text, which a page file holds as one line or as a list. */
const partsOf = (value) => (Array.isArray(value) ? value : typeof value === "string" && value.trim() ? [value] : []).map(String);

/**
 * What the editor offers for each key of a list's entries, worked out from the entries the page file
 * has: a key no entry has is not offered, and a key the editor does not know is left out (it is kept
 * from the entry a changed one came from).
 *
 * @param {Array<object>} entries - The list as the page file holds it.
 * @param {string} sectionType - The section's kind (some kinds size their pictures in the app).
 * @returns {Array<object>} One description per offered key, in the order the keys first appear.
 */
function keySpecs(entries, sectionType) {
  const order = [];
  for (const entry of entries) for (const key of Object.keys(entry)) if (!order.includes(key)) order.push(key);
  // Old cards store a bundled symbol. Keep it as the fallback when the uploaded icon is cleared.
  if (sectionType === "icon_cards" && order.includes("icon") && !order.includes("icon_url")) {
    order.splice(order.indexOf("icon") + 1, 0, "icon_url");
  }
  const specs = [];
  for (const key of order) {
    const present = entries.map((entry) => entry[key]).filter((value) => value !== undefined);
    const strings = present.every((value) => typeof value === "string");
    const required = entries.every((entry) => filled(entry[key]));
    // A row's text: the app reads it as one line or as a list of paragraphs, and a page file may hold both.
    const paragraphs = present.every((value) => typeof value === "string" || (Array.isArray(value) && value.every((part) => typeof part === "string")));
    if (Object.prototype.hasOwnProperty.call(PICTURE_LABELS, key) && strings) {
      const locked = SIZED_BY_PICTURE.has(sectionType);
      specs.push({ key, kind: "picture", label: PICTURE_LABELS[key], required, locked, ...(locked ? { lock_reason: LOCKED_PICTURE } : {}) });
    } else if (key === "icon" && strings) {
      specs.push({ key, kind: "icon", label: "Icon", required: true, options: [...new Set(present)] });
    } else if (key === "number" && present.every((value) => typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)))) {
      specs.push({ key, kind: "number", label: "Number", required: true, as: typeof present[0] });
    } else if (sectionType === "video_cards" && strings && (key === "location" || key === "youtube_url")) {
      specs.push(key === "youtube_url"
        ? { key, kind: "link", label: "YouTube URL", required: true, max: MAX_LINK }
        : { key, kind: "text", label: "Location", required: false, max: 160 });
    } else if (sectionType === "host_promo" && key === "route" && strings) {
      specs.push({ key, kind: "link", label: "Page address", required, max: MAX_LINK });
    } else if (Object.prototype.hasOwnProperty.call(LINK_LABELS, key) && strings) {
      specs.push({ key, kind: "link", label: LINK_LABELS[key], required, max: MAX_LINK });
    } else if (Object.prototype.hasOwnProperty.call(PARAGRAPH_LISTS, key) && paragraphs && present.some(Array.isArray)) {
      specs.push({ key, kind: "paragraphs", label: PARAGRAPH_LISTS[key][0], format: "html", required: entries.every((entry) => partsOf(entry[key]).length > 0), max: MAX_PARAGRAPHS });
    } else if (Object.prototype.hasOwnProperty.call(TEXT_LABELS, key) && strings) {
      const longest = present.reduce((length, value) => Math.max(length, value.length), 0);
      const html = HTML_KEYS.has(key);
      specs.push({
        key,
        kind: "text",
        format: html ? "html" : "text",
        label: TEXT_LABELS[key],
        required,
        max: html ? RICH_MAX : limitOf("x".repeat(longest)),
        multiline: html || present.some((value) => value.includes("\n") || value.length > 90),
        allow_line_breaks: html || present.some((value) => value.includes("\n")),
      });
    }
  }
  if (sectionType === "zigzag_section" && specs.some(spec=>spec.key==="image")) {
    specs.push({key:"image_position",kind:"choice",label:"Image position",options:["auto","left","right"]});
  }
  return specs;
}

/**
 * One entry of a list of things as the builder shows it: its offered keys (long text as the
 * editor's HTML) and the entry of the file it comes from. A number is left out: it follows the position.
 *
 * @param {object} entry - The entry as the page file holds it.
 * @param {number|null} origin - Its place in the file's list.
 * @param {Array<object>} keys - The list's key descriptions.
 * @returns {object} The builder's entry.
 */
function editorEntry(entry, origin, keys) {
  const out = { origin };
  for (const spec of keys) {
    const value = entry[spec.key];
    if (spec.kind === "number") continue;
    if (spec.kind === "choice") out[spec.key] = spec.options.includes(value) ? value : (entry.reversed ? "left" : "right");
    else if (spec.kind === "paragraphs") out[spec.key] = partsOf(value).map((part) => (spec.html ? part : pageHtml.fromText(part)));
    else if (spec.kind === "text" && spec.format === "html") out[spec.key] = spec.html ? String(value ?? "") : pageHtml.fromText(String(value ?? ""));
    else out[spec.key] = typeof value === "string" ? value : "";
  }
  return out;
}

/**
 * Describes a list of a page for the builder, or says it is not offered.
 *
 * @param {{key: string, value: Array, path: string, labelParts: string[], sectionId: string, sectionType: string, twin: boolean, lockReason: (string|null)}} list -
 *   The list's key and value in the page file, its path, the labels of the objects it sits in, and its section.
 * @returns {object|null} The list as one field, or null when it is not offered.
 */
function describeList({ key, value, path, labelParts, sectionId, sectionType, twin, lockReason }) {
  if (!Array.isArray(value) || value.length === 0) return null;
  const lock = { locked: twin, lock_reason: twin ? lockReason : null };
  const label = (name) => [...labelParts, name].filter(Boolean).join(" · ");
  if (key === "blocks" && value.every((entry) => isObject(entry) && typeof entry.type === "string")) {
    return { path, kind: "list", label: label("Text"), entry: "Block", of: "block", fixed: false, min: 1, max: blocks.MAX_BLOCKS, value: blocks.editorBlocks(value), ...lock };
  }
  const hostVideos = sectionId === 'successful_hosts_section' && sectionType === 'video_cards';
  const hostCards = (sectionId === 'yard_section' && sectionType === 'checklist') ||
    (sectionId === 'seeking_section' && sectionType === 'interest_cards');
  const homeList = key === 'items' && hostVideos ? ['Host videos', 'Video']
    : key === 'items' && hostCards ? ['Cards', 'Card']
    : sectionId === 'hosting_safety_section' && key === 'items' ? ['Cards','Card']
    : sectionId === 'host_cta_section' && key === 'benefits' ? ['Benefits','Benefit']
    : sectionId === 'host_cta_section' && key === 'ctas' ? ['Buttons','Button'] : null;
  if ((homeList || Object.prototype.hasOwnProperty.call(OBJECT_LISTS, key)) && value.every(isObject)) {
    const keys = keySpecs(value, sectionType);
    if (!keys.length) return null;
    const [name, entry] = homeList || OBJECT_LISTS[key];
    return {
      path,
      kind: "list",
      label: label(name),
      entry,
      of: "object",
      fixed: FIXED_LISTS.has(`${sectionId}/${key}`),
      min: (homeList || key === "cards" || (key === "rows" && sectionType === "zigzag_section")) && !FIXED_LISTS.has(`${sectionId}/${key}`) ? 0 : 1,
      max: (homeList || key === "cards" || (key === "rows" && sectionType === "zigzag_section")) && !FIXED_LISTS.has(`${sectionId}/${key}`) ? null : MAX_ENTRIES,
      keys,
      value: value.map((entry, index) => editorEntry(entry, index, keys)),
      ...lock,
    };
  }
  if (Object.prototype.hasOwnProperty.call(PARAGRAPH_LISTS, key) && value.every((entry) => typeof entry === "string")) {
    const [name, entry] = PARAGRAPH_LISTS[key];
    return { path, kind: "list", label: label(name), entry, of: "text", fixed: false, min: 1, max: MAX_PARAGRAPHS, format: "html", value: value.map((part) => pageHtml.fromText(part)), ...lock };
  }
  return null;
}

/** Checks one paragraph of a list of paragraphs: {error} or {html, text, cleaned}. */
function checkParagraph(raw) {
  const result = checkHtml({ label: "This paragraph", required: false, max: RICH_MAX }, typeof raw === "string" ? raw : "");
  if (result.error) return { error: result.error };
  if (!result.html) return { error: "Please enter the paragraph, or delete it." };
  return result;
}

/**
 * Checks a list the builder sends against the page file's own, and works out what is stored.
 *
 * @param {object} field - The list field from describeList().
 * @param {*} entries - The builder's entries.
 * @param {Array} file - The list as the page file holds it.
 * @param {{pictureExists: function(string): boolean}} options - Whether an uploaded picture is on disk.
 * @returns {{errors: Object<string, string>, value: Array, text: Array, origins?: Array<number|null>, cleaned: boolean, unchanged: boolean}}
 *   The problems, keyed by the list, entry or word they belong to (empty when none); the list for an
 *   app that reads HTML; the list in plain words; where each entry came from; whether cleaning took
 *   anything out; and whether this is simply the file's own list.
 */
function checkList(field, entries, file, { pictureExists }) {
  const path = field.path;
  if (field.of === "block") {
    const result = blocks.checkBlocks(entries, path);
    return { ...result, unchanged: !Object.keys(result.errors).length && same(blocks.editorBlocksFromApp(result.value), field.value) };
  }
  const one = lower(field.entry);
  const many = lower(field.label.split(" · ").pop());
  const none = { value: [], text: [], cleaned: false, unchanged: false };
  if (!Array.isArray(entries) || entries.length < field.min) return { errors: { [path]: `Keep at least one ${one}. To hide the ${many}, switch the section off instead.` }, ...none };
  if (field.max !== null && entries.length > field.max) return { errors: { [path]: `There can be up to ${field.max} ${many}.` }, ...none };

  const errors = {};
  let cleaned = false;
  if (field.of === "text") {
    const value = [];
    const text = [];
    entries.forEach((entry, index) => {
      const result = checkParagraph(entry);
      if (result.error) {
        errors[`${path}/${index}`] = result.error;
        return;
      }
      cleaned = cleaned || result.cleaned;
      value.push(result.html);
      text.push(result.text);
    });
    return { errors, value, text, cleaned, unchanged: !Object.keys(errors).length && same(value, field.value) };
  }

  if (field.fixed && (entries.length !== file.length || entries.some((entry, index) => !isObject(entry) || entry.origin !== index))) {
    return { errors: { [path]: `The ${many} here can't be added, removed or moved without an app release. Their words and pictures can be changed.` }, ...none };
  }
  const shipped = (key) => new Set(file.map((entry) => (isObject(entry) ? entry[key] : undefined)).filter((name) => typeof name === "string" && name));
  const specOf = new Map(field.keys.map((spec) => [spec.key, spec]));
  const value = [];
  const text = [];
  const origins = [];
  const shown = [];
  entries.forEach((entry, index) => {
    const at = `${path}/${index}`;
    if (!isObject(entry)) {
      errors[at] = `${field.entry} ${index + 1} can't be read. Please open the page again.`;
      return;
    }
    const origin = Number.isInteger(entry.origin) && entry.origin >= 0 && entry.origin < file.length && isObject(file[entry.origin]) ? entry.origin : null;
    const source = origin === null ? {} : file[origin];
    const html = {};
    const plain = {};
    const view = { origin };
    /** Puts a checked value in both shapes; an emptied optional word is left out unless the file's entry has the key. */
    const put = (key, forHtml, forPlain, isEmpty) => {
      if (isEmpty && !Object.prototype.hasOwnProperty.call(source, key)) return;
      html[key] = forHtml;
      plain[key] = forPlain;
    };
    for (const key of new Set([...Object.keys(source), ...field.keys.map((spec) => spec.key)])) {
      const spec = specOf.get(key);
      const raw = entry[key];
      const empty = spec ? `Please enter ${theLabel(spec.label)}, or delete the ${one}.` : "";
      if (!spec) {
        // Not something the editor offers: kept exactly as the file's entry has it.
        html[key] = source[key];
        plain[key] = source[key];
      } else if (spec.kind === "choice") {
        const initial = source.image_position ?? (source.reversed ? "left" : "right");
        const position = raw ?? initial;
        if (!spec.options.includes(position)) errors[`${at}/${key}`] = "Choose Automatic, Left or Right.";
        else {view[key]=position; if (position !== initial || source.image_position !== undefined) put(key,position,position,false);}
      } else if (spec.kind === "number") {
        const number = spec.as === "number" ? index + 1 : String(index + 1);
        html[key] = number;
        plain[key] = number;
      } else if (spec.kind === "paragraphs") {
        const parts = Array.isArray(raw) ? raw : [];
        view[key] = [];
        if (!parts.length && spec.required) errors[`${at}/${key}`] = `Keep at least one paragraph, or delete the ${one}.`;
        else if (parts.length > spec.max) errors[`${at}/${key}`] = `There can be up to ${spec.max} paragraphs.`;
        else {
          const htmlParts = [];
          const plainParts = [];
          parts.forEach((part, partIndex) => {
            const result = checkParagraph(part);
            if (result.error) {
              errors[`${at}/${key}/${partIndex}`] = result.error;
              return;
            }
            cleaned = cleaned || result.cleaned;
            htmlParts.push(result.html);
            plainParts.push(result.text);
          });
          view[key] = htmlParts;
          put(key, htmlParts, plainParts, !htmlParts.length);
        }
      } else if (spec.kind === "text" && spec.format === "html") {
        const result = checkHtml({ label: spec.label, required: spec.required, max: spec.max, empty }, typeof raw === "string" ? raw : "");
        if (result.error) errors[`${at}/${key}`] = result.error;
        else {
          cleaned = cleaned || result.cleaned;
          view[key] = result.html;
          put(key, result.html, result.text, !result.html);
        }
      } else if (spec.kind === "text") {
        const result = checkText({ label: spec.label, required: spec.required, max: spec.max, allow_line_breaks: spec.allow_line_breaks, empty }, typeof raw === "string" ? raw : "");
        if (result.error) errors[`${at}/${key}`] = result.error;
        else {
          view[key] = result.value;
          put(key, result.value, result.value, !result.value);
        }
      } else if (spec.kind === "link") {
        const address = key === "route" && raw === undefined ? source.route : raw;
        const result = checkLink({ key, required: spec.required, max: spec.max, empty }, address);
        if (result.error) errors[`${at}/${key}`] = result.error;
        else {
          view[key] = result.value;
          put(key, result.value, result.value, !result.value);
        }
      } else if (spec.kind === "icon") {
        if (!spec.options.includes(raw)) errors[`${at}/${key}`] = "Choose one of the icons this list already uses.";
        else {
          view[key] = raw;
          put(key, raw, raw, false);
        }
      } else if (spec.kind === "picture") {
        const name = typeof raw === "string" ? raw.trim() : "";
        // A picture of this list (an entry copied from another keeps its picture), or one uploaded here.
        const fromList = shipped(key).has(name);
        const uploaded = !spec.locked && (UPLOADED_PICTURE.test(name) || isLibraryPicture(name)) && pictureExists(name);
        if (!name && (!spec.required || (!spec.locked && raw === ""))) {
          view[key] = "";
          put(key, "", "", true);
        } else if (!fromList && !uploaded) errors[`${at}/${key}`] = spec.locked ? LOCKED : NO_UPLOAD;
        else {
          view[key] = name;
          put(key, name, name, false);
        }
      }
    }
    value.push(html);
    text.push(plain);
    origins.push(origin);
    // In the order the builder's own entries are written, so the file's own list compares equal.
    const ordered = { origin };
    for (const spec of field.keys) if (Object.prototype.hasOwnProperty.call(view, spec.key)) ordered[spec.key] = view[spec.key];
    shown.push(ordered);
  });
  return { errors, value, text, origins, cleaned, unchanged: !Object.keys(errors).length && same(shown, field.value) };
}

/**
 * A stored list as the builder shows it, so a saved list opens exactly as it was saved.
 *
 * @param {object} field - The list field from describeList().
 * @param {{format?: string, value: Array, origins?: Array}} edit - The stored change.
 * @returns {Array} The builder's entries (the file's own when the change is not a list).
 */
function listFromEdit(field, edit) {
  if (!edit || edit.format !== "list" || !Array.isArray(edit.value)) return field.value;
  if (field.of === "block") return blocks.editorBlocksFromApp(edit.value);
  if (field.of === "text") return edit.value.map((part) => String(part ?? ""));
  const stored = field.keys.map((spec) => ({ ...spec, html: true }));
  return edit.value.filter(isObject).map((entry, index) => {
    const origin = Array.isArray(edit.origins) ? edit.origins[index] : null;
    return editorEntry(entry, Number.isInteger(origin) && origin >= 0 && origin < field.value.length ? origin : null, stored);
  });
}

/** The words of some HTML or plain text on one line, for naming an entry. */
const wordsOf = (value) => pageHtml.plainText(String(value ?? "")).replace(/\s+/g, " ").trim();
/** What a reader would call an entry: its title or name, else its first words. */
function nameOf(field, entry) {
  const spec = field.keys.find((k) => k.kind === "text" && filled(entry[k.key]));
  const words = spec ? wordsOf(entry[spec.key]) : "";
  return words.length > 60 ? `${words.slice(0, 59)}…` : words;
}
const strip = ({ origin: _origin, ...rest }) => rest;

/**
 * The entries of a list that keep their order, by the longest run of positions that only rises.
 *
 * @param {number[]} positions - Each kept entry's old position, in the new order.
 * @returns {Set<number>} The places (in `positions`) of the entries that did not move.
 */
function steady(positions) {
  const tails = [];
  const before = positions.map(() => -1);
  positions.forEach((position, index) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (positions[tails[middle]] < position) low = middle + 1;
      else high = middle;
    }
    before[index] = low > 0 ? tails[low - 1] : -1;
    tails[low] = index;
  });
  const kept = new Set();
  for (let at = tails.length ? tails[tails.length - 1] : -1; at >= 0; at = before[at]) kept.add(at);
  return kept;
}

/** What changed between two lists of things: entries are paired when equal, else by where they came from. */
function diffObjects(field, from, to) {
  const pairOf = new Map();
  const taken = new Set();
  const keyOf = (entry) => JSON.stringify(strip(entry));
  to.forEach((entry, index) => {
    const wanted = keyOf(entry);
    const order = [index, ...from.keys()];
    const match = order.find((at) => at < from.length && !taken.has(at) && keyOf(from[at]) === wanted);
    if (match !== undefined) {
      pairOf.set(index, match);
      taken.add(match);
    }
  });
  const alike = (a, b) => field.keys.filter((spec) => same(a[spec.key], b[spec.key])).length;
  from.forEach((entry, at) => {
    if (taken.has(at) || entry.origin === null || entry.origin === undefined) return;
    let best = -1;
    to.forEach((candidate, index) => {
      if (pairOf.has(index) || candidate.origin !== entry.origin) return;
      if (best < 0 || alike(candidate, entry) > alike(to[best], entry)) best = index;
    });
    if (best >= 0) {
      pairOf.set(best, at);
      taken.add(at);
    }
  });

  const toOf = new Map([...pairOf].map(([index, at]) => [at, index]));
  const paired = [...pairOf.keys()].sort((a, b) => a - b);
  const still = steady(paired.map((index) => pairOf.get(index)));
  const moved = new Set(paired.filter((_, place) => !still.has(place)));
  const rows = [];
  from.forEach((entry, at) => {
    const name = nameOf(field, entry);
    const title = `${field.entry} ${at + 1}`;
    if (!toOf.has(at)) {
      rows.push({ label: name ? `${title} (${name})` : title, change: "removed", from: name, to: "" });
      return;
    }
    const index = toOf.get(at);
    const next = to[index];
    for (const spec of field.keys) {
      if (spec.kind === "number" || same(entry[spec.key], next[spec.key])) continue;
      const show = (value) => (Array.isArray(value) ? value.join("") : String(value ?? ""));
      rows.push({
        label: `${title} · ${spec.label}`,
        change: "changed",
        from: show(entry[spec.key]),
        to: show(next[spec.key]),
        ...(spec.format === "html" ? { format: "html" } : {}),
        ...(spec.kind === "picture" ? { kind: "picture" } : {}),
      });
    }
    if (moved.has(index)) rows.push({ label: name ? `${title} (${name})` : title, change: "moved", from: `Position ${at + 1}`, to: `Position ${index + 1}` });
  });
  to.forEach((entry, index) => {
    if (pairOf.has(index)) return;
    const name = nameOf(field, entry);
    const title = `${field.entry} ${index + 1}`;
    rows.push({ label: name ? `${title} (${name})` : title, change: "added", from: "", to: name });
  });
  return rows;
}

/** A block as HTML to show in the list of changes, and whether it is HTML at all. */
function blockView(block) {
  if (typeof block === "string") return { words: block, format: "html" };
  if (block.type === "heading") return { words: block.text };
  if (block.type === "paragraph") return { words: block.html, format: "html" };
  const tag = block.type === "ordered_list" ? "ol" : "ul";
  const points = block.items.map((item) => `<li>${item.html}${item.children.length ? `<ul>${item.children.map((child) => `<li>${child}</li>`).join("")}</ul>` : ""}</li>`);
  return { words: `<${tag}>${points.join("")}</${tag}>`, format: "html" };
}

/** What changed between two legal texts or two lists of paragraphs, block by block, in page order. */
function diffSequence(field, from, to) {
  const a = from.map((entry) => JSON.stringify(entry));
  const b = to.map((entry) => JSON.stringify(entry));
  // The longest run of blocks both texts share, in order: everything else was added, removed or changed.
  const width = b.length + 1;
  const table = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
  }
  const gaps = [];
  let gap = { gone: [], come: [] };
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      if (gap.gone.length || gap.come.length) gaps.push(gap);
      gap = { gone: [], come: [] };
      i += 1;
      j += 1;
    } else if (j < b.length && (i === a.length || table[i * width + j + 1] >= table[(i + 1) * width + j])) gap.come.push(j++);
    else gap.gone.push(i++);
  }
  if (gap.gone.length || gap.come.length) gaps.push(gap);

  const isBlock = field.of === "block";
  const headingAt = (list, index) => {
    for (let at = index - 1; at >= 0; at -= 1) if (list[at].type === "heading") return list[at].text.replace(/\s+/g, " ").trim().slice(0, 120);
    return null;
  };
  const named = (list, index) => {
    const group = isBlock && list[index].type !== "heading" ? headingAt(list, index) : null;
    return { label: isBlock ? BLOCK_NAMES[list[index].type] || "Block" : `${field.entry} ${index + 1}`, ...(group ? { group } : {}) };
  };
  // A block taken out in one place and put back unchanged in another was moved.
  const goneLeft = new Map();
  for (const g of gaps) for (const at of g.gone) goneLeft.set(at, a[at]);
  const movedTo = new Map();
  for (const g of gaps) {
    for (const index of g.come) {
      const match = [...goneLeft].find(([, json]) => json === b[index]);
      if (match) {
        movedTo.set(match[0], index);
        goneLeft.delete(match[0]);
      }
    }
  }
  const movedIn = new Set(movedTo.values());
  const rows = [];
  for (const g of gaps) {
    const gone = g.gone.filter((at) => !movedTo.has(at));
    const come = g.come.filter((index) => !movedIn.has(index));
    for (const at of g.gone.filter((index) => movedTo.has(index))) rows.push({ ...named(from, at), change: "moved", from: `Position ${at + 1}`, to: `Position ${movedTo.get(at) + 1}` });
    // In one place, a block that went and a block of the same kind that came are one changed block.
    const pairs = [];
    for (const at of gone) {
      const kind = isBlock ? from[at].type : "text";
      const index = come.find((candidate) => !pairs.some((pair) => pair[1] === candidate) && (isBlock ? to[candidate].type : "text") === kind);
      if (index !== undefined) pairs.push([at, index]);
    }
    const changedFrom = new Set(pairs.map((pair) => pair[0]));
    const changedTo = new Set(pairs.map((pair) => pair[1]));
    for (const [at, index] of pairs) {
      const before = blockView(from[at]);
      rows.push({ ...named(from, at), change: "changed", from: before.words, to: blockView(to[index]).words, ...(before.format ? { format: before.format } : {}) });
    }
    for (const at of gone.filter((index) => !changedFrom.has(index))) {
      const view = blockView(from[at]);
      rows.push({ ...named(from, at), change: "removed", from: view.words, to: "", ...(view.format ? { format: view.format } : {}) });
    }
    for (const index of come.filter((candidate) => !changedTo.has(candidate))) {
      const view = blockView(to[index]);
      rows.push({ ...named(to, index), change: "added", from: "", to: view.words, ...(view.format ? { format: view.format } : {}) });
    }
  }
  return rows;
}

/**
 * What publishing a list would change in the app, entry by entry, for the list of changes an admin
 * checks before publishing.
 *
 * @param {object} field - The list field from describeList().
 * @param {Array} from - The list the app shows now, as the builder shows it.
 * @param {Array} to - The draft's list.
 * @returns {Array<{label: string, group?: string, change: 'changed'|'added'|'removed'|'moved', from: string, to: string, format?: 'html', kind?: 'picture'}>} The changes, in page order.
 */
function diffList(field, from, to) {
  if (same(from, to)) return [];
  return field.of === "object" ? diffObjects(field, from, to) : diffSequence(field, from, to);
}

module.exports = { describeList, checkList, listFromEdit, diffList };
