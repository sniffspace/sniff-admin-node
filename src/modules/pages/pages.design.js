const { checkBlocks } = require("../builder/builder.blocks");
const { checkOptions } = require("../builder/builder.config");
const key = /^[a-zA-Z][a-zA-Z0-9_-]{0,99}$/;
const safeKey = (v) => typeof v === "string" && key.test(v) && !["constructor", "prototype", "__proto__"].includes(v);
const object = (v) => v && typeof v === "object" && !Array.isArray(v);

/**
 * Checks the page layout, including attachments to the final order of editable cards.
 *
 * @param {string} raw - Serialised layout.
 * @param {object} screen - Original screen and its managed fields.
 * @param {string} mode - Draft or publish validation.
 * @param {object[]} edits - Field changes submitted with this layout.
 * @returns {object} Checked JSON or an actionable validation error.
 */
function checkDesign(raw, screen, mode = "draft", edits = []) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return { error: "The page design is not valid JSON." };
  }
  if (
    !object(value) ||
    value.version !== 1 ||
    !Array.isArray(value.blocks) ||
    !Array.isArray(value.order) ||
    !Array.isArray(value.hidden) ||
    !object(value.names) ||
    !object(value.styles)
  )
    return { error: "This page design format is not supported." };
  const options = { ...checkOptions(), mode };
  const checked = checkBlocks({ sections: value.blocks }, options);
  if (!checked.ok) return { error: checked.errors[0]?.message || "Please check the new blocks." };
  const native = new Set((screen.sections || []).map((s) => s.id));
  // These screens use the visitor's single built-in page body instead of separate named sections.
  if (!native.size && ["not_found", "sitemap", "subscription_success"].includes(screen.screen ?? screen._screen)) {
    native.add("page_body");
  }
  const top = new Set(native);
  const ids = new Set(native);
  const boxes = new Set();
  const collect = (nodes, depth = 0) => {
    for (const node of nodes) {
      if (ids.has(node.id)) return false;
      ids.add(node.id);
      if (!depth) top.add(node.id);
      if (node.type === "box") boxes.add(node.id);
      if (node.blocks && !collect(node.blocks, depth + 1)) return false;
    }
    return true;
  };
  if (!collect(checked.content.sections)) return { error: "Each native section and block needs its own ID." };
  if (
    value.order.some((k) => !top.has(k)) ||
    new Set(value.order).size !== value.order.length ||
    value.hidden.some((k) => !ids.has(k))
  )
    return { error: "A layer in the page order is unknown or repeated." };
  for (const [id, name] of Object.entries(value.names))
    if (
      !safeKey(id) ||
      !ids.has(id) ||
      typeof name !== "string" ||
      !name.trim() ||
      name.length > 100 ||
      /[<>]/.test(name)
    )
      return { error: "Layer names can contain up to 100 characters of plain text." };
  const styles = {};
  for (const [id, style] of Object.entries(value.styles)) {
    if (!native.has(id) || !safeKey(id)) return { error: "The appearance belongs to an unknown section." };
    const styled = checkBlocks({ sections: [{ id, type: "section", v: 1, style }] }, options);
    if (!styled.ok) return { error: styled.errors[0].message };
    styles[id] = styled.content.sections[0].style;
  }
  const extra = {};
  if (value.rowSlots !== undefined) {
    const invalid = { error: "Choose a visible section, banner field or card for each group of blocks." };
    if (!object(value.rowSlots)) return invalid;
    const targets = new Set();
    const counts = new Map();
    const anchors = new Set();
    for (const section of require("./pages.content").inventory(screen).sections) {
      if (section.locked) continue;
      anchors.add(section.switch_path);
      for (const field of section.fields) {
        if ((section.type === "hero_section" || section.id === "hero_section") && field.kind === "text" && !field.locked &&
            /^sections\/[^/]+\/data\/(title|kicker|description|mobile_description|desktop_description)$/.test(field.path)) {
          anchors.add(field.path);
        }
        if (field.of === "object" && !field.locked && !field.fixed && !field.path.endsWith("/ctas")) counts.set(field.path, field.value.length);
      }
    }
    for (const edit of Array.isArray(edits) ? edits : []) {
      if (counts.has(edit?.path) && Array.isArray(edit.value)) counts.set(edit.path, edit.value.length);
    }
    const roots = new Map(checked.content.sections.map(layer => [layer.id, layer]));
    const ordered = new Set(value.order);
    const reserved = new Set(Object.keys(value.slots ?? {}));
    const containsSlot = layer => reserved.has(layer.id) || layer.blocks?.some(containsSlot);
    for (const [id, path] of Object.entries(value.rowSlots)) {
      const host = roots.get(id);
      if (!host || host.type !== "section" || ordered.has(id) || containsSlot(host) || typeof path !== "string" || targets.has(path)) return invalid;
      if (anchors.has(path)) {
        targets.add(path);
        continue;
      }
      const split = path.lastIndexOf("/");
      const count = counts.get(path.slice(0, split));
      const index = path.slice(split + 1);
      if (!count || !/^(0|[1-9]\d*)$/.test(index) || Number(index) >= count) return invalid;
      targets.add(path);
    }
    extra.rowSlots = value.rowSlots;
  }
  if (value.slots !== undefined) {
    if (!object(value.slots)) return { error: "Choose a container for each original section." };
    const used = new Set();
    for (const [box, section] of Object.entries(value.slots)) {
      if (!boxes.has(box) || !native.has(section) || used.has(section)) return { error: "Each original section can appear in one existing container on this page." };
      used.add(section);
    }
    extra.slots = value.slots;
  }
  if (value.cards !== undefined) {
    if (screen.screen !== "home" || !object(value.cards)) return { error: "The homepage card settings are invalid." };
    for (const [id, card] of Object.entries(value.cards)) {
      if (!/^(?:locations_section|activity_section|stats_section)\.[a-z0-9_-]{1,120}$/.test(id) || !object(card))
        return { error: "This homepage card is unknown." };
      for (const [field, item] of Object.entries(card)) {
        const valid =
          field === "enabled"
            ? typeof item === "boolean"
            : field === "title" || field === "wording"
              ? typeof item === "string" && item.length <= 255 && !/[<>]/.test(item)
              : field === "image" &&
                typeof item === "string" &&
                (item === "" || (/^https:\/\/[^\s<>"\\]+$/i.test(item) && item.length <= 1000));
        if (!valid) return { error: "Choose a valid card name, picture or visibility setting." };
      }
    }
    extra.cards = value.cards;
  }
  if (value.hiddenFields !== undefined) {
    if (
      !Array.isArray(value.hiddenFields) ||
      value.hiddenFields.some(
        (path) =>
          typeof path !== "string" ||
          path.length > 300 ||
          !/^sections\/[\w-]+\/data(?:\/[\w-]+)+$|^page\/managed_content\/text\/[\w-]+\/value$/.test(path) ||
          path.split("/").some((key) => ["__proto__", "constructor", "prototype"].includes(key)),
      )
    )
      return { error: "An item in the visibility settings is invalid." };
    extra.hiddenFields = [...new Set(value.hiddenFields)];
  }
  return {
    value: JSON.stringify({
      ...extra,
      version: 1,
      order: value.order,
      blocks: checked.content.sections,
      names: value.names,
      styles,
      hidden: [...new Set(value.hidden)],
    }),
  };
}
module.exports = { checkDesign };
