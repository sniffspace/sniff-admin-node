// Media - what a request may hold. Limits follow dtm_newsroom's columns: name and the link 500
// characters, picture title and alt 100.
const Joi = require("joi");
const { listQuerySchema } = require("../../helpers/pagination.helper");

const id = Joi.number().integer().min(1).max(2147483647).required().messages({ "number.base": "That media item id is not valid.", "number.integer": "That media item id is not valid.", "number.min": "That media item id is not valid.", "number.max": "That media item id is not valid." });
const plain = (label, max) =>
  Joi.string().trim().max(max).pattern(/^[^<>]*$/).messages({ "string.max": `${label} can be up to ${max} characters.`, "string.pattern.base": `${label} can't contain < or >.`, "string.base": `${label} must be text.`, "string.empty": `Please enter ${label.toLowerCase()}.` });
const day = Joi.string()
  .trim()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .custom((value, helpers) => {
    const [y, m, d] = value.split("-").map(Number);
    const real = new Date(Date.UTC(y, m - 1, d));
    return y >= 1900 && real.getUTCFullYear() === y && real.getUTCMonth() === m - 1 && real.getUTCDate() === d ? value : helpers.message("Publish date must be a real date, like 2026-11-30.");
  })
  .required()
  .messages({ "string.pattern.base": "Publish date must be a real date, like 2026-11-30.", "any.required": "Please choose a publish date.", "string.empty": "Please choose a publish date." });

const form = Joi.object({
  name: plain("A title", 500).min(1).required().messages({ "any.required": "Please enter a title.", "string.min": "Please enter a title." }),
  publish_date: day,
  media_type: Joi.string().valid("link", "pdf").required().messages({ "any.only": "Choose whether this item links to an article or holds a PDF.", "any.required": "Choose whether this item links to an article or holds a PDF." }),
  /* An article address must be a web address; it may be left empty (the app then shows no "Read" link). */
  link: Joi.string().trim().max(500).uri({ scheme: ["http", "https"] }).allow("").default("").messages({ "string.uri": "The article link must start with http:// or https://.", "string.uriCustomScheme": "The article link must start with http:// or https://.", "string.max": "The article link can be up to 500 characters." }),
  /* Checked against the stored text in the helper: old formatted text may stay, new text may not hold < or >. */
  description: Joi.string().max(20000).allow("").default("").messages({ "string.max": "The description can be up to 20,000 characters." }),
  image_title: plain("The picture title", 100).allow("").default(""),
  image_alt: plain("The picture description", 100).allow("").default(""),
  sort_order: Joi.number().integer().min(0).max(1000000).messages({ "number.base": "Sort order must be a whole number.", "number.integer": "Sort order must be a whole number.", "number.min": "Sort order cannot be below 0.", "number.max": "Sort order is too large." }),
  enabled: Joi.boolean().required().messages({ "boolean.base": "Shown in the app must be true or false.", "any.required": "Say whether the item is shown in the app." }),
});

module.exports = {
  list: listQuerySchema(["id", "name", "publish_date", "sort_order", "enabled"]).keys({ status: Joi.string().valid("enabled", "disabled").messages({ "any.only": "Status must be enabled or disabled." }) }),
  id: Joi.object({ id }),
  create: form,
  edit: form,
  status: Joi.object({ enabled: Joi.boolean().required().messages({ "boolean.base": "Shown in the app must be true or false.", "any.required": "Say whether the item is shown in the app." }) }),
  remove: Joi.object({ confirm: Joi.string().valid("DELETE").required().messages({ "any.only": "Type DELETE to confirm.", "any.required": "Type DELETE to confirm." }) }),
};
