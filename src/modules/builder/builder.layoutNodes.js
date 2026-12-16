// Small makers for the layouts written in code (builder.templates.js and builder.pageTemplates.js).

/** Makes a named section. */
const section = (id, label, blocks) => ({ id, type: "section", v: 1, advanced: { label }, blocks });
/** Makes a block, leaving out the parts it does not have. */
const node = (id, type, props, blocks) => ({
  id,
  type,
  v: 1,
  ...(props ? { props } : {}),
  ...(blocks ? { blocks } : {}),
});
const heading = (id, text, level = 2) => node(id, "heading", { text, level });
const paragraph = (id, text) => node(id, "rich_text", { html: "<p>" + text + "</p>" });

module.exports = { section, node, heading, paragraph };
