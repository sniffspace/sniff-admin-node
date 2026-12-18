// Page builder P2.2 (owner's go, 9 December 2026): the block checker.
// A builder page is `{ sections: [...] }`; a section and every block inside it is
//   { id, type, v, props, style, advanced, blocks }
// where `type` and `v` name a block the app can draw and its version (design 10.3), `props` holds
// its words, pictures and links, `style` holds design token names only, `advanced` the per-device
// and visibility choices, and `blocks` the blocks inside it (only for a block that holds others).
// Nothing reaches the database unless the whole tree passes (design section 17): known types and
// versions only; only the fields a block has, each within its type and limit; plain words without
// < or > (refused and said, never taken out quietly); rich text cleaned to the tags the app shows;
// links only https, mailto, tel, the site's own addresses and anchors; pictures only the app's own
// files or our storage; embeds only from allowed sites; unique ids; a bounded depth.
// A draft may be unfinished, so a required field left empty is refused only when publishing.
// The list of blocks is design 7.2. The ready-made components of 7.3 and admin-made components are
// added to BLOCKS in Phase 5; the app's renderer (Phase 3) draws exactly what is described here.
const { clean } = require("../pages/pages.html");
const { MAX_DEPTH } = require("./builder.content");
const styleChoices = require("./builder.styles");

const MAX_ERRORS = 50;
// `from` (P2.4) names the import's link of a block into the old app's screen; see OLD_APP_KEYS.
const NODE_KEYS = new Set(["id", "type", "v", "props", "style", "advanced", "blocks", "from"]);
// P2.4, the old-app view (design 10.4): an imported page keeps `old_app: { screen, base, links }`, the
// screen's original JSON and where each block came from. sniff-node uses it only while it has the
// fingerprint the import recorded (sniff-node src/config/oldAppBases.config.js), so it is kept exactly
// as it is - never cleaned, it is today's file - and only its form is checked here.
const OLD_APP_KEYS = ["screen", "base", "links"];
const OLD_SCREEN = /^[a-z0-9_]{1,100}$/;
// Names that could reach an object's prototype are never a link's name.
const FORBIDDEN_NAMES = new Set(["__proto__", "prototype", "constructor"]);
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const KEY = /^[a-z0-9_-]{1,100}$/;
const DEVICES = ["phone", "tablet", "desktop"];
/* The app's own picture files, as the page files name them (the same rule as the Page manager's). */
const SHIPPED_PICTURE = /^(?:[A-Za-z0-9][A-Za-z0-9 ._-]*\/)*[A-Za-z0-9][A-Za-z0-9 ._-]*\.(?:webp|png|jpe?g|gif|avif)$/i;
const VIDEO_FILE = /\.(?:mp4|webm|mov)$/i;
/* Anything that could split or disguise an address: spaces, control characters and backslashes. */
const UNSAFE_IN_ADDRESS = /[\s\\\u0000-\u001f\u007f]/;
/* Control characters a person never types; a new line and a tab are fine in plain words. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const text = (max, label, options = {}) => ({ kind: "text", max, label, ...options });
const rich = (max, label, options = {}) => ({ kind: "rich", max, label, ...options });
const link = (label, options = {}) => ({ kind: "link", label, ...options });
const picture = (label, options = {}) => ({ kind: "picture", label, ...options });
const choice = (values, label, options = {}) => ({ kind: "choice", values, label, ...options });
const int = (min, max, label) => ({ kind: "int", min, max, label });
const bool = (label) => ({ kind: "bool", label });
const pattern = (regex, label, options = {}) => ({ kind: "pattern", regex, label, ...options });
const items = (max, fields, label) => ({ kind: "items", max, fields, label });
const strings = (maxCount, max, label) => ({ kind: "strings", maxCount, max, label });
const block = (label, fields = {}, holds = false) => ({ label, versions: [1], fields, holds });
const listOf = (label) => block(label, { title: text(150, "the title"), limit: int(1, 24, "how many to show") });

/* Every basic block of design 7.2: its name in the admin, its fields, and whether it holds other blocks. */
const BLOCKS = Object.freeze({
  section: block("Section", { background_picture: picture("the background picture") }, true),
  box: block("Box", {}, true),
  columns: block("Columns", { count: int(1, 6, "the number of columns"), split: choice(["equal","narrow-left","wide-left"], "the column widths"), image_position: choice(["auto", "left", "right"], "the image position") }, true),
  grid: block("Grid", { columns: int(1, 6, "the number of columns") }, true),
  spacer: block("Spacer"),
  divider: block("Divider"),
  heading: block("Heading", { text: text(300, "the text", { required: true }), level: int(1, 6, "the heading level") }),
  text: block("Text", { text: text(5000, "the text", { required: true }) }),
  rich_text: block("Rich text", { html: rich(200000, "the text", { required: true }) }),
  picture: block("Picture", { src: picture("the picture", { required: true }), alt: text(300, "a description of the picture", { required: true, unless: "decorative" }), decorative: bool("decorative"), caption: text(300, "the caption"), href: link("the link") }),
  icon: block("Icon", { name: pattern(/^[a-z0-9-]{1,60}$/, "the icon", { required: true }), label: text(150, "the label") }),
  button: block("Button", { label: text(80, "the label", { required: true }), href: link("where it goes", { required: true }), new_tab: bool("open in a new tab"), variant: choice(["primary", "secondary", "text"], "the look") }),
  link: block("Link", { text: text(300, "the text", { required: true }), href: link("where it goes", { required: true }), new_tab: bool("open in a new tab") }),
  list: block("List", { items: items(200, { text: text(1000, "the text", { required: true }) }, "the items"), ordered: bool("numbered") }),
  badge: block("Badge", { text: text(60, "the text", { required: true }) }),
  quote: block("Quote", { text: text(2000, "the quote", { required: true }), name: text(150, "the name"), role: text(150, "the role") }),
  video: block("Video", { source: choice(["storage", "youtube", "vimeo"], "a video address", { required: true }), video_id: pattern(/^[A-Za-z0-9_-]{1,32}$/, "the video's id"), src: { kind: "video", label: "the video file" }, title: text(150, "the title", { required: true }), poster: picture("the cover picture") }),
  table: block("Table", { rows: items(200, { cells: strings(20, 1000, "the cells") }, "the rows"), header: bool("first row is a heading") }),
  tabs: block("Tabs", { labels: strings(12, 80, "the tab names") }, true),
  accordion: block("Accordion", { labels: strings(50, 300, "the headings") }, true),
  carousel: block("Slider", { auto_play: bool("play slides automatically") }, true),
  popup: block("Popup", { title: text(150, "the title"), trigger_label: text(80, "the button's label") }, true),
  gallery: block("Gallery", { items: items(100, { src: picture("the picture", { required: true }), alt: text(300, "a description of the picture") }, "the pictures") }),
  show_more: block("Show more", { label: text(80, "the label"), less_label: text(80, "the label when open") }, true),
  spaces_list: listOf("Spaces list"),
  reviews_list: listOf("Reviews list"),
  home_feed: block("Live homepage section", {
    source: choice(["Latest spaces", "Locations", "Activities", "Statistics", "Testimonials", "FAQs"], "content source", { required: true }),
    title: text(300, "the heading"), show_title: bool("show the heading"),
    subtitle: text(300, "the introduction"), show_subtitle: bool("show the introduction"),
    cta_label: text(80, "the spaces button"), show_cta: bool("show the spaces button"),
    guest_label: text(80, "the guest tab"), host_label: text(80, "the host tab"),
  }),
  news_list: block("Blog articles", {
    title: text(300, "the heading"), cta_label: text(80, "the articles button"),
    show_title: bool("show the heading"), show_cta: bool("show the articles button"),
    limit: int(1, 24, "how many to show"),
  }),
  page_list: listOf("Page list"),
  // P2.5: the same list sniff-node answers (builderData.service.js COUNTS); dogs and completed bookings are the homepage's numbers.
  count: block("Count", { of: choice(["spaces", "reviews", "dogs", "completed_bookings", "hosts", "guests"], "what to count", { required: true }), label: text(150, "the label") }),
  form: block("Form", {
    form_key: pattern(KEY, "the form's key", { required: true }),
    title: text(150, "the title"),
    submit_label: text(80, "the button's label"),
    fields: items(30, { name: pattern(/^[a-z][a-z0-9_]{0,39}$/, "the field's key", { required: true }), label: text(150, "the label", { required: true }), kind: choice(["text", "email", "phone", "number", "date", "choice", "checkbox", "message"], "the kind of field", { required: true }), required: bool("required"), options: strings(50, 150, "the choices") }, "the fields"),
  }),
  logo: block("Logo", { href: link("where it goes") }),
  menu: block("Menu", { menu_key: pattern(KEY, "the menu", { required: true }) }),
  account_buttons: block("Account buttons"),
  social_links: block("Social links", { items: items(12, { network: choice(["facebook", "instagram", "tiktok", "youtube", "linkedin", "x"], "the network", { required: true }), href: link("the address", { required: true }) }, "the links") }),
  search_box: block("Search box", { placeholder: text(150, "the hint") }),
  app_badges: block("App store badges", { ios_href: link("the App Store address"), android_href: link("the Google Play address") }),
  /* Design 7.5: a part saved once and shown on many pages, named by its key; it sits beside the sections, never inside one. */
  saved_section: { ...block("Saved section", { key: pattern(KEY, "the Saved section", { required: true }) }), top: true },
  embed: block("Embed", { url: { kind: "embed", label: "the address", required: true }, title: text(150, "the title", { required: true }), height: int(100, 2000, "the height") }),
});

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const empty = (value) => value === undefined || value === null || value === "";

/**
 * Whether an address may be used as a link: https, mailto, tel, an address of the site, or an anchor.
 *
 * @param {string} href - The address.
 * @returns {boolean} True when it is one of those.
 */
function safeLink(href) {
  if (UNSAFE_IN_ADDRESS.test(href)) return false;
  if (href.startsWith("/")) return !href.startsWith("//");
  if (href.startsWith("#")) return /^#[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(href);
  if (/^mailto:/i.test(href)) return /^mailto:[^<>@:/?#]+@[^<>@:/?#]+\.[^<>@:/?#]+$/i.test(href);
  if (/^tel:/i.test(href)) return /^tel:\+?[0-9()-]{3,20}$/i.test(href);
  return httpsUrl(href) !== null;
}

/**
 * Reads an https address with a host and no sign-in part.
 *
 * @param {string} address - The address.
 * @returns {(URL|null)} The address, or null when it is anything else.
 */
function httpsUrl(address) {
  if (typeof address !== "string" || UNSAFE_IN_ADDRESS.test(address) || !/^https:\/\/[^/]/i.test(address)) return null;
  let url;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  return url.protocol === "https:" && url.hostname && !url.username && !url.password ? url : null;
}

/**
 * Checks a builder page: every section and block, however deep.
 *
 * @param {*} content - The page, `{ sections: [...] }`.
 * @param {{mode?: ("draft"|"publish"), mediaOrigins?: string[], embedHosts?: string[], savedSections?: boolean}} [options] - "publish"
 *   also refuses a required field left empty; the origins our pictures and videos are served from;
 *   the sites an embed may load from (none: no embed is accepted).
 *   `savedSections: false` refuses a Saved section (inside a Saved section, a header or a footer).
 * @returns {{ok: boolean, content: (object|null), cleaned: string[], errors: Array<{path: string, code: string, message: string}>, more: boolean}}
 *   A cleaned copy to store (the content given is never changed), the places whose rich text was
 *   cleaned, and up to 50 problems, each with its place.
 */
function checkBlocks(content, { mode = "draft", mediaOrigins = [], embedHosts = [], savedSections = true, sitePart = null } = {}) {
  const publishing = mode === "publish";
  const origins = new Set(mediaOrigins);
  const hosts = new Set(embedHosts);
  const errors = [];
  const cleaned = [];
  const ids = new Set();
  let more = false;
  const add = (path, code, message) => {
    if (errors.length >= MAX_ERRORS) more = true;
    else errors.push({ path, code, message });
  };
  const full = () => errors.length >= MAX_ERRORS;
  const fromStorage = (address, extension) => {
    const url = httpsUrl(address);
    return Boolean(url) && origins.has(url.origin) && (!extension || extension.test(url.pathname));
  };

  /** Checks one value against its field; returns the value to keep. */
  function field(value, spec, path, name, props) {
    const what = `${name}: ${spec.label}`;
    if (spec.kind === "link" && typeof value === "string") value = value.trim();
    const missing = empty(value) || (Array.isArray(value) && value.length === 0 && spec.required);
    if (missing) {
      if (publishing && spec.required && !(spec.unless && props[spec.unless] === true)) add(path, "required", `${name}: enter ${spec.label}.`);
      if (empty(value)) return value;
    }
    switch (spec.kind) {
      case "text":
        if (typeof value !== "string") return add(path, "wrong_type", `${what} must be text.`), value;
        if (/[<>]/.test(value) || CONTROL.test(value)) return add(path, "not_plain", `${what} can't contain the < or > characters.`), value;
        if (value.length > spec.max) add(path, "too_long", `${what} can be up to ${spec.max.toLocaleString("en-AU")} characters.`);
        return value;
      case "rich": {
        if (typeof value !== "string") return add(path, "wrong_type", `${what} must be text.`), value;
        const { html } = clean(value);
        if (html.length > spec.max) add(path, "too_long", `${what} can be up to ${spec.max.toLocaleString("en-AU")} characters.`);
        if (html !== value) cleaned.push(path);
        return html;
      }
      case "link":
        if (typeof value !== "string") return add(path, "wrong_type", `${what} must be an address.`), value;
        if (value.length > 2000) add(path, "too_long", `${what} can be up to 2,000 characters.`);
        else if (!safeLink(value)) add(path, "bad_link", `${what} must start with https://, mailto:, tel:, / (a page of this site) or # (a place on this page).`);
        return value;
      case "picture":
        if (typeof value !== "string" || value.length > 500 || !((SHIPPED_PICTURE.test(value) && !value.includes("..")) || fromStorage(value))) add(path, "bad_picture", `${what} must be chosen from the picture library.`);
        return value;
      case "video":
        if (typeof value !== "string" || value.length > 500 || /["'<>]/.test(value) || !fromStorage(value, VIDEO_FILE)) {
          add(path, "bad_video", "Video: choose an HTTPS address for an MP4, WebM or MOV file from your media storage.");
        }
        return value;
      case "embed": {
        const url = typeof value === "string" && value.length <= 2000 ? httpsUrl(value) : null;
        if (!url || !hosts.has(url.hostname)) add(path, "bad_embed", `${what} must be an https address of an allowed site.`);
        return value;
      }
      case "choice":
        if (!spec.values.includes(value)) add(path, "bad_value", `${what} must be one of: ${spec.values.join(", ")}.`);
        return value;
      case "pattern":
        if (typeof value !== "string" || !spec.regex.test(value)) add(path, "bad_value", `${what} is not valid.`);
        return value;
      case "int":
        if (!Number.isInteger(value) || value < spec.min || value > spec.max) add(path, "bad_value", `${what} must be a whole number from ${spec.min} to ${spec.max}.`);
        return value;
      case "bool":
        if (typeof value !== "boolean") add(path, "wrong_type", `${what} must be on or off.`);
        return value;
      case "strings":
        if (!Array.isArray(value)) return add(path, "wrong_type", `${what} must be a list.`), value;
        if (value.length > spec.maxCount) return add(path, "too_many", `${what}: up to ${spec.maxCount}.`), value;
        return value.map((entry, i) => field(entry, text(spec.max, spec.label), `${path}[${i}]`, name, props));
      case "items":
        if (!Array.isArray(value)) return add(path, "wrong_type", `${what} must be a list.`), value;
        if (value.length > spec.max) return add(path, "too_many", `${what}: up to ${spec.max}.`), value;
        return value.map((entry, i) => (isObject(entry) ? fields(entry, spec.fields, `${path}[${i}]`, name) : (add(`${path}[${i}]`, "wrong_type", `${what}: each one must be an object.`), entry)));
      default:
        throw new Error(`builder.blocks: no check for a field of kind ${spec.kind}`);
    }
  }

  /** Checks an object's fields against their specs, refusing any other key; returns the copy to keep. */
  function fields(values, specs, path, name) {
    const kept = {};
    for (const key of Object.keys(values)) {
      if (full()) break;
      if (!Object.hasOwn(specs, key)) add(`${path}.${key}`, "unknown_field", `${name} has no setting called "${String(key).slice(0, 40)}".`);
      else kept[key] = field(values[key], specs[key], `${path}.${key}`, name, values);
    }
    if (publishing) {
      for (const [key, spec] of Object.entries(specs)) {
        if (spec.required && !Object.hasOwn(values, key) && !(spec.unless && values[spec.unless] === true)) add(`${path}.${key}`, "required", `${name}: enter ${spec.label}.`);
      }
    }
    return kept;
  }

  /**
   * Checks the selected theme values before the block can be saved or published.
   *
   * @param {object} value - Style settings for the block.
   * @param {string} path - Location in the page for validation messages.
   * @param {string} name - Block label for the editor.
   * @returns {object} The original settings, including any supported legacy spelling.
   */
  function style(value, path, name) {
    if (!isObject(value)) return add(path, "wrong_type", `${name}: the style settings are not valid.`), value;
    for (const [key, chosen] of Object.entries(value)) {
      const options = Object.hasOwn(styleChoices, key) ? styleChoices[key] : [];
      // The renderer also accepts the older spelling in saved pages.
      const allowed = (token) => options.includes(token) || (key === "align" && token === "center");
      const good = isObject(chosen)
        ? Object.keys(chosen).length > 0 && Object.entries(chosen).every(([device, token]) => DEVICES.includes(device) && allowed(token))
        : allowed(chosen);
      if (!good) add(`${path}.${key}`, "bad_style", `${name}: choose the style "${String(key).slice(0, 40)}" from the list.`);
    }
    return value;
  }
  const ADVANCED = {
    anchor: pattern(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/, "the anchor name"),
    hide_on: { kind: "devices", label: "the devices to hide on" },
    show_to: choice(["everyone", "signed_in", "signed_out"], "who sees it"),
    label: text(150, "the accessibility label"),
    effect: choice(["none", "fade_in", "slide_up", "zoom_in"], "the entrance effect"),
  };
  /** Checks advanced settings. */
  function advanced(value, path, name) {
    if (!isObject(value)) return add(path, "wrong_type", `${name}: the advanced settings are not valid.`), value;
    const { hide_on: hideOn, ...rest } = value;
    const { hide_on: unused, ...specs } = ADVANCED;
    const kept = fields(rest, specs, path, name);
    if (hideOn !== undefined) {
      if (!Array.isArray(hideOn) || hideOn.length > DEVICES.length || !hideOn.every((device) => DEVICES.includes(device))) add(`${path}.hide_on`, "bad_value", `${name}: choose phone, tablet or desktop to hide on.`);
      kept.hide_on = hideOn;
    }
    return kept;
  }

  /** Checks one section or block and everything inside it; returns the copy to keep. */
  function walk(value, path, level) {
    if (!isObject(value)) return add(path, "not_a_block", "Each block must be an object."), value;
    const spec = typeof value.type === "string" && Object.hasOwn(BLOCKS, value.type) ? BLOCKS[value.type] : null;
    if (!spec) return add(path, "unknown_type", `This page uses a block the app does not have: "${String(value.type).slice(0, 40)}".`), value;
    const name = spec.label;
    if (!spec.versions.includes(value.v)) return add(path, "unknown_version", `${name}: version ${String(value.v).slice(0, 10)} is not one the app has.`), value;
    if (spec.top && !savedSections) return add(path, "not_allowed_here", `${name} can only be shown on a page or a template.`), value;
    if (level > 0 && spec.top) return add(path, "misplaced", `${name} sits beside the sections, not inside one.`), value;
    if (level === 0 && value.type !== "section" && !spec.top) return add(path, "not_a_section", "A page is made of sections: put this block inside a section."), value;
    if (level > 0 && value.type === "section") return add(path, "misplaced", "A section can't be inside another block."), value;
    if (typeof value.id !== "string" || !ID.test(value.id)) add(`${path}.id`, "bad_id", `${name}: its id is missing or not valid.`);
    else if (ids.has(value.id)) add(`${path}.id`, "duplicate_id", `${name}: another block already has the id "${value.id}".`);
    else ids.add(value.id);
    const kept = {};
    for (const key of Object.keys(value)) {
      if (full()) break;
      if (!NODE_KEYS.has(key)) add(`${path}.${key}`, "unknown_field", `${name} has no part called "${String(key).slice(0, 40)}".`);
      else if (key === "props") kept.props = isObject(value.props) ? fields(value.props, spec.fields, `${path}.props`, name) : (add(`${path}.props`, "wrong_type", `${name}: its settings are not valid.`), value.props);
      else if (key === "style") kept.style = style(value.style, `${path}.style`, name);
      else if (key === "advanced") kept.advanced = advanced(value.advanced, `${path}.advanced`, name);
      else if (key === "from") {
        if (typeof value.from !== "string" || !ID.test(value.from) || FORBIDDEN_NAMES.has(value.from)) add(`${path}.from`, "bad_from", `${name}: its link to the old app's screen is not valid.`);
        else kept.from = value.from;
      }
      else if (key === "blocks") {
        if (!spec.holds) add(`${path}.blocks`, "no_children", `${name} can't hold other blocks.`);
        else if (!Array.isArray(value.blocks)) add(`${path}.blocks`, "wrong_type", `${name}: its blocks must be a list.`);
        // Refused here, before going further down: a tree of any depth costs only MAX_DEPTH steps.
        else if (level >= MAX_DEPTH && value.blocks.length) add(`${path}.blocks`, "too_deep", `Blocks can be up to ${MAX_DEPTH} levels deep inside a section.`);
        else {
          kept.blocks = [];
          for (let i = 0; i < value.blocks.length && !full(); i += 1) kept.blocks.push(walk(value.blocks[i], `${path}.blocks[${i}]`, level + 1));
          if (kept.blocks.length < value.blocks.length) more = true;
        }
      } else kept[key] = value[key];
    }
    // The generic field list cannot express that each provider requires a different identifier.
    if (value.type === "video" && kept.props) {
      const { source, video_id: id, src, title } = kept.props;
      if (publishing && typeof title === "string" && title && !title.trim()) {
        add(path + ".props.title", "required", "Video: enter a title.");
      }
      if (source === "storage") {
        if (!empty(id)) add(path + ".props.video_id", "bad_video", "Video: choose one video address.");
        if (publishing && empty(src)) add(path + ".props.src", "required", "Video: enter a file address from your media storage.");
      } else if (source === "youtube" || source === "vimeo") {
        const provider = source === "youtube" ? "YouTube" : "Vimeo";
        const valid = source === "youtube" ? /^[\w-]{11}$/ : /^[1-9]\d{0,11}$/;
        if (!empty(src)) add(path + ".props.src", "bad_video", "Video: choose one video address.");
        if ((publishing || !empty(id)) && !(typeof id === "string" && valid.test(id))) {
          add(path + ".props.video_id", "bad_video", "Video: enter a valid " + provider + " video address.");
        }
      }
    }
    // A block sent with no settings at all still owes its required ones.
    if (publishing && !Object.hasOwn(value, "props")) fields({}, spec.fields, `${path}.props`, name);
    return kept;
  }

  if (!isObject(content) || !Array.isArray(content.sections)) {
    add("", "not_a_page", "A page must hold a list of sections.");
    return { ok: false, content: null, cleaned, errors, more };
  }
  for (const key of Object.keys(content)) if (key !== "sections" && key !== "old_app" && !(key === "navigation" && sitePart) && !(["notice", "brand"].includes(key) && sitePart === "site_header") && !(["social", "phone_menus", "footer_settings"].includes(key) && sitePart === "site_footer")) add(key, "unknown_field", `A page has no part called "${String(key).slice(0, 40)}".`);
  if (Object.hasOwn(content, "navigation")) {
    const path = require("./builder.navigation").menuProblem(content.navigation, sitePart, publishing);
    if (path) add(path, "invalid_menu", "Check the menu label and destination. Use a site path or a full web address.");
  }
  if (Object.hasOwn(content, "notice") && sitePart === "site_header") {
    const path = require("./builder.navigation").noticeProblem(content.notice, publishing);
    if (path) add(path, "invalid_notice", "Check the announcement text. A linked phrase must appear in the announcement and have a site path or secure web address.");
  }
  if (sitePart === "site_footer" && Object.hasOwn(content, "footer_settings")) {
    const path = require("./builder.navigation").footerProblem(content.footer_settings, publishing);
    if (path) add(path, "invalid_footer", "Check the footer text, support note and secure web addresses. Only {year} is available in the copyright text.");
  }
  if (sitePart === "site_footer" && Object.hasOwn(content, "phone_menus") && typeof content.phone_menus !== "boolean") {
    add("phone_menus", "invalid_boolean", "Choose whether footer menus appear on phones.");
  }
  for (const [key, fields] of [["brand", ["logo", "share_image"]], ["social", ["facebook", "instagram", "tiktok", "youtube"]]]) {
    if (Object.hasOwn(content, key) && !require("./builder.navigation").validSiteUrls(content[key], fields))
      add(key, "invalid_site_address", "Choose a secure web address or clear the setting to use the original.");
  }
  const hasOldApp = Object.hasOwn(content, "old_app");
  if (hasOldApp) {
    const oldApp = content.old_app;
    const wellFormed = isObject(oldApp) && Object.keys(oldApp).length === OLD_APP_KEYS.length && OLD_APP_KEYS.every((key) => Object.hasOwn(oldApp, key))
      && typeof oldApp.screen === "string" && OLD_SCREEN.test(oldApp.screen) && isObject(oldApp.base) && isObject(oldApp.links);
    if (!wellFormed) add("old_app", "bad_old_app", "The record of the old app's screen that this page keeps is not valid.");
  }
  const sections = [];
  for (let i = 0; i < content.sections.length && !full(); i += 1) sections.push(walk(content.sections[i], `sections[${i}]`, 0));
  // One more problem than the list holds is enough to say there are more.
  if (full() && sections.length < content.sections.length) more = true;
  const ok = errors.length === 0;
  return { ok, content: ok ? { sections, ...(hasOldApp ? { old_app: content.old_app } : {}), ...(content.navigation ? { navigation: content.navigation } : {}), ...(content.notice ? { notice: content.notice } : {}), ...(content.brand ? { brand: content.brand } : {}), ...(content.social ? { social: content.social } : {}), ...(content.footer_settings ? { footer_settings: content.footer_settings } : {}), ...(Object.hasOwn(content, "phone_menus") ? { phone_menus: content.phone_menus } : {}) } : null, cleaned, errors, more };
}

// Only offer block versions the visitor renderer draws. Stored pages can still contain newer blocks.
const EDITABLE_TYPES = "section box columns grid spacer divider heading text rich_text picture icon button link list badge quote video table tabs accordion gallery carousel show_more count home_feed news_list saved_section".split(" ");
const editorBlocks = Object.fromEntries(EDITABLE_TYPES.map((type) => [type, BLOCKS[type]]));
// Previously saved documents allow 24. The visitor feed accepts at most 20 per request.
editorBlocks.news_list = {
  ...BLOCKS.news_list,
  fields: { ...BLOCKS.news_list.fields, limit: int(1, 20, "articles to show (1–20)") },
};

module.exports = { BLOCKS, editorBlocks, MAX_ERRORS, checkBlocks, safeLink };
