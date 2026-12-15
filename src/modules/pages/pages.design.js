const { checkBlocks } = require("../builder/builder.blocks");
const { checkOptions } = require("../builder/builder.config");
const key = /^[a-zA-Z][a-zA-Z0-9_-]{0,99}$/;
const safeKey = (v) => typeof v === "string" && key.test(v) && !["constructor", "prototype", "__proto__"].includes(v);
const object = (v) => v && typeof v === "object" && !Array.isArray(v);

/** Checks native ordering, editor names and styles alongside the same block model as new pages. */
function checkDesign(raw, screen, mode = "draft") {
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
