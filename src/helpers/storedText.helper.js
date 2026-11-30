// Text the old site wrote into the shared database can carry HTML (`<br>` in
// descriptions and reviews). Anything shown as text is cleaned on READ: a <br>
// becomes a real line break, every other tag goes (leaving a space so words
// never run together), entities are decoded, spacing is tidied. It is never
// rendered as markup - it is data.
const ENTITIES = [
  [/&nbsp;/gi, " "],
  [/&lt;/gi, "<"],
  [/&gt;/gi, ">"],
  [/&quot;/gi, '"'],
  [/&#0*39;/g, "'"],
  [/&apos;/gi, "'"],
  [/&amp;/gi, "&"], // last, so "&amp;lt;" reads "&lt;" and not "<"
];

const toDisplayText = (value, { singleLine = false } = {}) => {
  if (value === null || value === undefined) return "";
  let text = String(value)
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<[^>]*>/g, " ");
  for (const [pattern, replacement] of ENTITIES) text = text.replace(pattern, replacement);
  text = text
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return singleLine ? text.replace(/\n+/g, " ").trim() : text;
};

module.exports = { toDisplayText };
