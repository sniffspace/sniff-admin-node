// Page manager (owner, 2026-12-08): what an admin may change on an app content page, worked out
// from the page file itself, and how a change is checked before it is stored.
//
// Offered: the words (an allowlist of keys - a key added to a page file later stays untouched
// until it is added here), each section's on/off switch, and the pictures. Never offered: links,
// icon names, block kinds, option lists, numbers, or the file's `seo` block (the website's search
// titles come from the seo_meta table, so editing them here would change nothing).
//
// A change is stored as {path, value, was}: `was` is the fingerprint of the words it replaces.
// sniff-node (src/services/pageEdits.service.js) lays an edit only where the file still holds
// those words, so the two must agree on paths and on the fingerprint - both are pinned in tests.
//
// Long text (paragraphs, descriptions, list points - owner, 8 Dec 2026) is written as HTML. Its
// change is stored as {path, value: clean HTML, text: the same as plain words, format: "html", was}:
// sniff-node serves the HTML to an app that asks for it and the words to every other app, so an
// older app never shows a tag. Titles, headings, buttons, labels and picture descriptions stay
// plain words. A link's words are not offered on their own any more: a link is part of its
// paragraph's HTML, and changing its words alone (without the paragraph) broke the link.
const crypto = require("node:crypto");
const pageHtml = require("./pages.html");
const { KNOWN_PLACEHOLDERS, theLabel, checkText, checkHtml, checkLink } = require("./pages.rules");
const { TEXT_LABELS, SHADOWED_BY, PAGE_LABELS, PICTURE_LABELS, LINK_LABELS, MAX_LINK, SIZED_BY_PICTURE, LOCKED_PICTURE, UPLOADED_PICTURE, HTML_KEYS, RICH_MAX, limitOf } = require("./pages.keys");
const lists = require("./pages.lists");
const { isLibraryPicture } = require("./pages.pictures");

const LOCKED_TWIN = "This part of the page can't be changed here: its section name is used twice in the page file.";
/* Keys that are never offered: a link's words belong to its paragraph. */
const SKIPPED_KEYS = new Set(["links"]);
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const MISSING = Symbol("missing");

/**
 * The fingerprint stored with an edit: the first 16 characters of the SHA-256 of the replaced
 * value written as JSON. sniff-node computes it the same way (pinned in both servers' tests).
 *
 * @param {*} value - The value as it stands in the page file.
 * @returns {string} Sixteen lowercase hex characters.
 */
function fingerprint(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value) ?? "undefined").digest("hex").slice(0, 16);
}

// Owner, 8 Dec 2026: "title proper rakho abhi confusion bahot hai". Each section of the 21 pages by
// what it is on the page, and where it shows - never its developer id ("hero_section").
const SECTION_NAMES = Object.freeze({
  hero_section: ["Top banner", "The picture and words across the top of the page."],
  value_section: ["Vision and mission", "The cards that introduce the vision, mission and other values."],
  successful_hosts_section: ["Host videos", "Add or replace a YouTube video, then edit its title and location."],
  yard_section: ["Is your yard", "Add a yard card or select one to change its wording and picture."],
  seeking_section: ["Space types", "Add, reorder or edit the spaces guests are looking for."],
  story_intro_section: ["Story heading", "The heading above the story."],
  story_rows_section: ["Our story", "The story, in rows of words beside a picture."],
  final_section: ["Closing message", "The message and picture at the bottom of the page."],
  members_section: ["Team members", "The team, each with a photo and a few words."],
  intro_section: ["Introduction", "The words under the top banner."],
  benefits_section: ["Benefits", "The benefits, in rows of words beside a picture."],
  host_steps_section: ["Steps for hosts", "The steps a host follows, in order."],
  guest_steps_section: ["Steps for guests", "The steps a guest follows, in order."],
  benefits_cards_section: ["Benefit cards", "The benefit cards, each with an icon."],
  consideration_cards_section: ["Things to consider", "The cards of things to consider, each with an icon."],
  safety_cards_section: ["Safety cards", "The safety cards, each with an icon."],
  space_size_instructions: ["How to measure a space", "The steps for measuring a space, with their pictures."],
  brochure_download_section: ["Brochure downloads", "The brochures to download and the form to ask for one."],
  media_cards_section: ["News items", "The words around the news items. The items themselves are changed in Media."],
  header_section: ["Page title", "The page's title and the trail of links above it."],
  article_section: ["Page text", "The page's text: its headings, paragraphs and lists."],
  tabs_section: ["Host and guest tabs", "The two tabs that switch between the host and the guest text."],
  host_article_section: ["Host waiver", "The waiver text for hosts."],
  guest_article_section: ["Guest waiver", "The waiver text for guests."],
});
const humanise = (key) => {
  const words = String(key).replace(/_section$/, "").replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Section";
};

const wordingScreens = new Set(["find_space", "space_details", "egift_card", "gift_card_view", "guest_injury_incident_report", "promotional"]);
const wordingOnly = screen => wordingScreens.has(screen?.screen ?? screen?._screen);

/**
 * Collects display text for working forms without changing validation, submissions or business data.
 * @param {object} screen - A registered content source.
 * @returns {object[]} Plain text fields with their original paths and limits.
 */
function applicationWords(screen) {
  const fields = [];
  const add = (path, label, value) => {
    if (typeof value !== "string" || !value.trim() || /[<>]/.test(value)) return;
    fields.push({ path, label, value, kind: "text", format: "text", required: true, locked: false, lock_reason: null,
      max: limitOf(value), multiline: value.length > 90 || value.includes("\n"), allow_line_breaks: value.includes("\n"),
      empty: "Enter the wording for this field." });
  };
  const safeKey = key => /^[a-zA-Z0-9_-]+$/.test(key) && !FORBIDDEN_SEGMENTS.has(key);
  for (const [key, item] of Object.entries(screen.managed_content?.text ?? {})) {
    if (!safeKey(key) || /^seo_|_url$|_route$/.test(key)) continue;
    add("page/managed_content/text/" + key + "/value", humanise(key), item?.value);
  }
  for (const section of screen.sections ?? []) {
    if (!safeKey(section.id) || screen.sections.filter(item => item.id === section.id).length !== 1) continue;
    const base = "sections/" + section.id + "/data/";
    const data = section.data ?? {};
    const group = humanise(section.id) + " · ";
    for (const [key, value] of Object.entries(data)) {
      if (!safeKey(key)) continue;
      const display = ["title", "mobile_title", "search_placeholder", "space_count_label", "rating_label", "price_unit", "dogs_label", "capacity_label", "area_label"];
      if (display.includes(key) || (screen.screen === "egift_card" &&
        /^(description|kicker|headline|headline_highlight|subtitle|terms|validity|question|select_payment_method|paypal_redirect|terms_prefix|save_and_continue|collapsed_\w+|field_\w+|placeholder_\w+|\w+_(?:label|title|help))$/.test(key))) {
        add(base + key, group + humanise(key), value);
      }
    }
    if (screen.screen !== "guest_injury_incident_report") continue;
    for (const bucket of ["labels", "messages", "breadcrumbs"]) {
      for (const [key, value] of Object.entries(data[bucket] ?? {})) {
        if (safeKey(key)) add(base + bucket + "/" + key, (/^success_/.test(key) ? "Confirmation · " : group) + humanise(key), value);
      }
    }
    for (const [key, item] of Object.entries(data.fields ?? {})) {
      if (!safeKey(key)) continue;
      for (const name of ["label", "placeholder", "help"]) add(base + "fields/" + key + "/" + name, humanise(key) + " · " + humanise(name), item?.[name]);
    }
    if (Array.isArray(data.blocks)) data.blocks.forEach((block, i) =>
      add(base + "blocks/" + i + "/text", group + "Paragraph " + (i + 1), block?.text));
  }
  return fields;
}

/**
 * Lists what the editor offers for one page: every section with its switch, and in each the words
 * and pictures that may be changed, with their labels and limits.
 *
 * @param {{sections: Array}} screen - The page as its file holds it.
 * @returns {{sections: Array<{id: string, label: string, heading: string, type: string, enabled: boolean, switch_path: string, locked: boolean, fields: Array}>, page_fields: Array}}
 *   The editor's outline: the sections, and the words of the page itself.
 */
function inventory(screen) {
  if (wordingOnly(screen)) return { sections: [], page_fields: applicationWords(screen) };
  const sections = Array.isArray(screen && screen.sections) ? screen.sections : [];
  const idCounts = sections.reduce((counts, s) => counts.set(s && s.id, (counts.get(s && s.id) || 0) + 1), new Map());
  const out = [];

  sections.forEach((section) => {
    if (!section || typeof section.id !== "string" || !section.id || section.id.includes("/")) return;
    const twin = idCounts.get(section.id) > 1;
    const type = typeof section.type === "string" ? section.type : "";
    const fields = [];
    const base = `sections/${section.id}/data`;

    const add = (path, labelParts, value, kind) => {
      const label = labelParts.filter(Boolean).join(" · ");
      const lock = { locked: twin, lock_reason: twin ? LOCKED_TWIN : null };
      if (kind === "picture") {
        const lockedForSize = SIZED_BY_PICTURE.has(type);
        fields.push({ path, label, kind, value, locked: twin || lockedForSize, lock_reason: twin ? LOCKED_TWIN : lockedForSize ? LOCKED_PICTURE : null });
      } else if (kind === "link") {
        fields.push({ path, label, kind, value, required: value.trim() !== "", max: MAX_LINK, ...lock });
      } else if (kind === "html") {
        fields.push({ path, label, kind: "text", format: "html", value, html: pageHtml.fromText(value), multiline: true, allow_line_breaks: true, required: value.trim() !== "", max: RICH_MAX, ...lock });
      } else {
        fields.push({ path, label, kind, format: "text", value, multiline: value.includes("\n") || value.length > 90, allow_line_breaks: value.includes("\n"), required: value.trim() !== "", max: limitOf(value), ...lock });
      }
    };

    const walk = (node, trail, labelParts) => {
      if (!node || typeof node !== "object" || Array.isArray(node)) return;
      // Words the app never draws beside the key that replaces them are not offered.
      const shadowed = new Set(Object.entries(SHADOWED_BY).flatMap(([owner, keys]) => (typeof node[owner] === "string" ? keys : [])));
      for (const [key, value] of Object.entries(node)) {
        if (FORBIDDEN_SEGMENTS.has(key) || SKIPPED_KEYS.has(key) || shadowed.has(key) || key.includes("/")) continue;
        const path = `${trail}/${key}`;
        if (typeof value === "string") {
          if (Object.prototype.hasOwnProperty.call(PICTURE_LABELS, key)) add(path, [...labelParts, PICTURE_LABELS[key]], value, "picture");
          else if (Object.prototype.hasOwnProperty.call(LINK_LABELS, key)) add(path, [...labelParts, LINK_LABELS[key]], value, "link");
          else if (Object.prototype.hasOwnProperty.call(TEXT_LABELS, key)) add(path, [...labelParts, TEXT_LABELS[key]], value, HTML_KEYS.has(key) ? "html" : "text");
        } else if (Array.isArray(value)) {
          // A list is one field: its entries are changed, added, deleted and moved together (pages.lists.js).
          const list = lists.describeList({ key, value, path, labelParts, sectionId: section.id, sectionType: type, twin, lockReason: LOCKED_TWIN });
          if (list) fields.push(list);
        } else if (value && typeof value === "object") {
          walk(value, path, [...labelParts, humanise(key)]);
        }
      }
    };
    walk(section.data, base, []);
    // Preserve the original positions of interactive steps, help answers and gallery photos.
    // Only the displayed fields are offered. Their routes, metrics and internal keys stay intact.
    const data = section.data;
    const expose = (tail, label, value, kind = "text") => {
      if (typeof value === "string") add(base + "/" + tail, [label], value, kind);
    };
    if (screen.screen === "become_host" && ["hero_section", "green_cta_section", "faq_section"].includes(section.id)) {
      expose("button_url", "Button URL", data?.button_url, "link");
    }
    if (screen.screen === "home") {
      if (["hosting_safety_section", "latest_spaces_section", "gallery_section"].includes(section.id)) expose("cta/route", "Button URL", data?.cta?.route, "link");
      if (section.id === "about_section") expose("route", "Link URL", data?.route, "link");
      if (section.id === "blog_section") expose("button_url", "Button URL", data?.button_url, "link");
    }
    if (screen.screen === "home" && section.id === "how_sniffspace_works_section" && Array.isArray(data?.columns)) {
      data.columns.forEach((column, i) => {
        const prefix = "columns/" + i + "/";
        const name = column?.id === "guest" ? "Guest" : column?.id === "host" ? "Host" : "Tab " + (i + 1);
        expose(prefix + "title", name + " tab", column?.title);
        expose(prefix + "cta/label", name + " button", column?.cta?.label);
        expose(prefix + "cta/route", name + " button URL", column?.cta?.route, "link");
        if (Array.isArray(column?.steps)) column.steps.forEach((step, j) => {
          const label = name + " step " + (j + 1);
          expose(prefix + "steps/" + j + "/title", label + " heading", step?.title);
          expose(prefix + "steps/" + j + "/detail", label + " description", step?.detail);
        });
      });
    }
    if (screen.screen === "home" && ["testimonials_section", "faq_section"].includes(section.id) && Array.isArray(data?.tabs)) {
      data.tabs.forEach((tab, i) => expose("tabs/" + i + "/label", "Tab " + (i + 1) + " label", tab?.label));
    }
    if (screen.screen === "home" && section.id === "gallery_section" && Array.isArray(data?.images)) {
      data.images.forEach((name, i) => expose("images/" + i, "Gallery picture " + (i + 1), name, "picture"));
    }
    if (screen.screen === "become_host" && Array.isArray(data?.items) && !fields.some(field => field.path === base + "/items")) {
      data.items.forEach((item, i) => {
        const prefix = "items/" + i + "/";
        if (["yard_section", "seeking_section", "successful_hosts_section"].includes(section.id)) {
          const label = "Card " + (i + 1);
          expose(prefix + "title", label + " heading", item?.title);
          if (section.id === "successful_hosts_section") expose(prefix + "location", label + " location", item?.location);
          else expose(prefix + "image", label + " picture", item?.image, "picture");
        }
        if (section.id !== "faq_section") return;
        expose(prefix + "question", "Question " + (i + 1), item?.question);
        if (!Array.isArray(item?.answer_blocks)) {
          expose(prefix + "answer", "Answer " + (i + 1), item?.answer);
          return;
        }
        item.answer_blocks.forEach((block, j) => {
          const label = "Answer " + (i + 1) + " · Part " + (j + 1);
          const blockPath = prefix + "answer_blocks/" + j + "/";
          if (block?.type === "bullets" && Array.isArray(block.items)) {
            block.items.forEach((point, k) => expose(blockPath + "items/" + k, label + " · Point " + (k + 1), point));
          } else expose(blockPath + "text", label, block?.text);
        });
      });
    }

    const [name, description] = Object.prototype.hasOwnProperty.call(SECTION_NAMES, section.id) ? SECTION_NAMES[section.id] : [humanise(section.id), ""];
    out.push({
      id: section.id,
      label: name,
      description,
      heading: section.data && typeof section.data.title === "string" ? section.data.title : "",
      type,
      enabled: section.enabled === true,
      switch_path: `sections/${section.id}/enabled`,
      locked: twin,
      fields,
    });
  });
  // Words of the page itself, such as the title in the phone's top bar: "page/<key>".
  const pageFields = [];
  for (const [key, label] of Object.entries(PAGE_LABELS)) {
    const value = screen && Object.prototype.hasOwnProperty.call(screen, key) ? screen[key] : undefined;
    if (typeof value !== "string") continue;
    pageFields.push({ path: `page/${key}`, label, kind: "text", format: "text", value, multiline: false, allow_line_breaks: false, required: value.trim() !== "", max: limitOf(value), empty: `Please enter ${theLabel(label)}.`, locked: false, lock_reason: null });
  }
  if (screen?.screen === "not_found" && Array.isArray(screen.help_links)) {
    screen.help_links.forEach((link, index) => {
      const value = link?.label;
      if (typeof value !== "string") return;
      const label = "Help link " + (index + 1);
      pageFields.push({ path: "page/help_links/" + index + "/label", label, kind: "text", format: "text",
        value, multiline: false, allow_line_breaks: false, required: Boolean(value.trim()), max: limitOf(value),
        empty: "Please enter the link wording.", locked: false, lock_reason: null });
    });
  }
  if (!screen?.screen || ["home", "become_host"].includes(screen.screen)) {
    for (const [key, entry] of Object.entries(screen?.managed_content?.text ?? {})) {
      if (!/^[A-Za-z0-9_-]+$/.test(key) || FORBIDDEN_SEGMENTS.has(key) || typeof entry?.value !== "string") continue;
      const value = entry.value;
      const label = humanise(key);
      pageFields.push({ path: `page/managed_content/text/${key}/value`, label, kind: "text", format: "text", value, multiline: value.length > 90 || value.includes("\n"), allow_line_breaks: value.includes("\n"), required: value.trim() !== "", max: limitOf(value), locked: false, lock_reason: null });
    }
  }
  return { sections: out, page_fields: pageFields };
}

/**
 * Reads the value an edit's path points at in a page, the same way sniff-node finds it.
 *
 * @param {{sections: Array}} screen - The page as its file holds it.
 * @param {string} path - "sections/<id>/enabled", "sections/<id>/data/..." or "page/<key>".
 * @returns {*} The value, or the MISSING symbol.
 */
function valueAt(screen, path) {
  if (path === "page/builder_layout") return "";
  if (typeof path !== "string" || path.length > 300) return MISSING;
  const parts = path.split("/");
  if (parts[0] === "page") {
    if (parts.length === 5 && parts[1] === "managed_content" && parts[2] === "text" && parts[4] === "value" && !FORBIDDEN_SEGMENTS.has(parts[3]) && Object.hasOwn(screen?.managed_content?.text ?? {}, parts[3])) {
      const value = screen.managed_content.text[parts[3]]?.value;
      return typeof value === "string" ? value : MISSING;
    }
    if (screen?.screen === "not_found" && /^page\/help_links\/(0|[1-9]\d{0,4})\/label$/.test(path)) {
      const label = screen.help_links?.[Number(parts[2])]?.label;
      return typeof label === "string" ? label : MISSING;
    }
    const known = parts.length === 2 && Object.prototype.hasOwnProperty.call(PAGE_LABELS, parts[1]) && screen && Object.prototype.hasOwnProperty.call(screen, parts[1]);
    return known && typeof screen[parts[1]] === "string" ? screen[parts[1]] : MISSING;
  }
  if (parts.length < 3 || parts[0] !== "sections" || parts.some((part) => !part || FORBIDDEN_SEGMENTS.has(part))) return MISSING;
  const sections = Array.isArray(screen && screen.sections) ? screen.sections : [];
  const matches = sections.filter((section) => section && section.id === parts[1]);
  if (matches.length !== 1) return MISSING;
  if (parts[2] === "enabled" && parts.length === 3) return matches[0].enabled;
  if (parts[2] !== "data" || parts.length < 4) return MISSING;
  let node = matches[0];
  for (const part of parts.slice(2)) {
    const index = /^\d{1,5}$/.test(part) ? Number(part) : null;
    if (index !== null ? !Array.isArray(node) || index >= node.length : !node || typeof node !== "object" || Array.isArray(node) || !Object.prototype.hasOwnProperty.call(node, part)) return MISSING;
    node = node[index !== null ? index : part];
  }
  return node;
}

/**
 * The paths of the edits that no longer fit the page: the words they replaced have since been
 * changed or moved in the file (or the part is gone), so sniff-node would not lay them; or the part
 * is not changed that way any more (a change to one word inside a list, from before lists were
 * changed whole).
 *
 * @param {{sections: Array}} screen - The page as its file holds it now.
 * @param {Array<{path: string, was: string, format?: string}>} edits - Stored edits.
 * @returns {Set<string>} The stale paths.
 */
function staleOf(screen, edits) {
  const stale = new Set();
  const stored = Array.isArray(edits) ? edits : [];
  if (!stored.length) return stale;
  const outline = inventory(screen);
  const offered = new Map(outline.page_fields.map((field) => [field.path, field.kind]));
  if (!wordingOnly(screen)) offered.set("page/builder_layout","layout");
  for (const section of outline.sections) {
    offered.set(section.switch_path, "switch");
    for (const field of section.fields) offered.set(field.path, field.kind);
  }
  for (const edit of stored) {
    const path = edit && edit.path;
    const current = valueAt(screen, path);
    const kind = offered.get(path);
    const fits = kind !== undefined && (kind === "list") === (edit.format === "list") && (kind === "layout") === (edit.format === "layout");
    if (current === MISSING || !fits || fingerprint(current) !== edit.was) stale.add(path);
  }
  return stale;
}

/**
 * Checks the changes an admin wants on one page, against the page file as it stands now.
 *
 * @param {{sections: Array}} screen - The page as its file holds it.
 * @param {Array<{path: string, value: *}>} wanted - Every change the draft should hold.
 * @param {{pictureExists: function(string): boolean}} options - Whether an uploaded picture is on disk.
 * @returns {{errors: Object<string, string>, edits: Array<{path: string, value: (string|boolean), was: string, text?: string, format?: "html"}>, cleaned: string[]}}
 *   The problems by path (empty when none); the changes to store - those equal to the file's own
 *   value are left out; and the paths of the HTML fields from which something the app can't show
 *   (a script, a picture, a style, an unsafe link) was taken out, so the admin can be told.
 */
function check(screen, wanted, { pictureExists }) {
  const outline = inventory(screen);
  const offered = new Map();
  for (const section of outline.sections) {
    offered.set(section.switch_path, { kind: "switch", section, locked: section.locked, lock_reason: section.locked ? LOCKED_TWIN : null });
    for (const field of section.fields) offered.set(field.path, field);
  }
  for (const field of outline.page_fields) offered.set(field.path, field);

  const errors = {};
  const edits = [];
  const cleaned = [];
  const seen = new Set();
  for (const item of Array.isArray(wanted) ? wanted : []) {
    const path = item && typeof item.path === "string" ? item.path : "";
    if (seen.has(path)) {
      errors[path] = "This part of the page was sent twice.";
      continue;
    }
    seen.add(path);
    if (path === "page/builder_layout" && !wordingOnly(screen)) {
      if (item.value === "") continue;
      const design = require("./pages.design").checkDesign(item.value, screen, "draft", wanted);
      if (design.error) errors[path] = design.error;
      else edits.push({path,format:"layout",value:design.value,was:fingerprint("")});
      continue;
    }
    const field = offered.get(path);
    if (!field) {
      // Never over a list's own message for the same place (a word inside a list is named by its path too).
      errors[path || "edits"] = errors[path || "edits"] || "That part of the page can't be changed here.";
      continue;
    }
    if (field.locked) {
      errors[path] = field.kind === "picture" && field.lock_reason === LOCKED_PICTURE ? "This picture can't be changed without an app release." : field.lock_reason;
      continue;
    }
    const shipped = valueAt(screen, path);
    let value;
    if (field.kind === "switch") {
      if (typeof item.value !== "boolean") {
        errors[path] = `Choose whether the “${field.section.label}” section is shown.`;
        continue;
      }
      value = item.value;
    } else if (field.kind === "picture") {
      const name = typeof item.value === "string" ? item.value.trim() : "";
      if (typeof item.value!=="string" || (name && name !== shipped && !((UPLOADED_PICTURE.test(name) || isLibraryPicture(name)) && pictureExists(name)))) {
        errors[path] = "That picture was not uploaded here. Please upload it again.";
        continue;
      }
      value = name;
    } else if (field.kind === "list") {
      const result = lists.checkList(field, item.value, shipped, { pictureExists });
      if (Object.keys(result.errors).length) {
        Object.assign(errors, result.errors);
        continue;
      }
      if (result.cleaned) cleaned.push(path);
      // The file's own list, however the builder wrote it, is not a change.
      if (result.unchanged) continue;
      edits.push({ path, format: "list", value: result.value, text: result.text, ...(result.origins ? { origins: result.origins } : {}), was: fingerprint(shipped) });
      continue;
    } else if (field.kind === "link") {
      if (item.value === shipped) continue;
      const result = checkLink(field, item.value);
      if (result.error) {
        errors[path] = result.error;
        continue;
      }
      value = result.value;
    } else if (field.format === "html") {
      if (item.value === shipped) continue;
      const result = checkHtml(field, item.value);
      if (result.error) {
        errors[path] = result.error;
        continue;
      }
      if (result.cleaned) cleaned.push(path);
      // The file's own words, however the editor wrote them, are not a change.
      if (result.html === field.html) continue;
      edits.push({ path, value: result.html, text: result.text, format: "html", was: fingerprint(shipped) });
      continue;
    } else {
      if (item.value === shipped) continue;
      if (wordingOnly(screen) && typeof item.value === "string") {
        const variables = value => (value.match(/\{\{?[^{}]+\}\}?/g) || []).sort().join(" ");
        if (variables(item.value) !== variables(shipped) || /[{}]/.test(item.value.replace(/\{\{?[^{}]+\}\}?/g, ""))) {
          errors[path] = variables(shipped) ? "Keep the original placeholders " + variables(shipped) + "." : "Remove the extra brackets.";
          continue;
        }
      }
      const result = checkText(field, item.value);
      if (result.error) {
        errors[path] = result.error;
        continue;
      }
      value = result.value;
    }
    if (value === shipped) continue;
    edits.push({ path, value, was: fingerprint(shipped) });
  }
  return { errors, edits, cleaned };
}

/**
 * Presents earlier single-card edits as lists without changing saved history or the source screen.
 *
 * @param {object} screen - The current page file.
 * @param {object[]} edits - Stored page changes.
 * @returns {object[]} Compatible edits, retaining unmatched changes for the stale warning.
 */
function groupHostEdits(screen, edits) {
  if (screen?.screen !== "become_host" || !edits.length) return edits;
  const occupied = new Set(edits.map(edit => edit?.path));
  const grouped = new Map();
  const remaining = [];
  for (const edit of edits) {
    const match = /^(sections\/(successful_hosts_section|yard_section|seeking_section)\/data\/items)\/(\d+)\/(title|location|image)$/.exec(edit?.path);
    if (!match || occupied.has(match[1]) || typeof edit.value !== "string") {
      remaining.push(edit);
      continue;
    }
    const [, path, section, index, key] = match;
    const current = valueAt(screen, path);
    const item = Array.isArray(current) && current[Number(index)];
    const allowed = key === "title" || (section === "successful_hosts_section" ? key === "location" : key === "image");
    if (!allowed || !item || typeof item[key] !== "string" || fingerprint(item[key]) !== edit.was) {
      remaining.push(edit);
      continue;
    }
    if (!grouped.has(path)) {
      const value = current.map(row => ({ ...row }));
      grouped.set(path, { path, format: "list", value, text: value, was: fingerprint(current), origins: current.map((_, i) => i) });
    }
    grouped.get(path).value[Number(index)][key] = edit.value;
  }
  return [...remaining, ...grouped.values()];
}

module.exports = { groupHostEdits, wordingOnly, fingerprint, inventory, valueAt, staleOf, check, KNOWN_PLACEHOLDERS, UPLOADED_PICTURE, MISSING };
