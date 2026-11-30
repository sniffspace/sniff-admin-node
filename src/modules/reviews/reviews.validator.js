const Joi = require("joi");
const { listQuerySchema } = require("../../helpers/pagination.helper");
const { day } = require("../dashboard/dashboard.validator");
const { restrictedWords, wordList, RESTRICTED_FREE_TEXT_WORDS } = require("../customers/customers.edit");
const { SORTS, KINDS } = require("./reviews.queries");

const KIND_KEYS = Object.keys(KINDS);
const id = (label) =>
  Joi.number().integer().min(1).max(2147483647).messages({ "number.base": `That ${label} id is not valid.`, "number.integer": `That ${label} id is not valid.`, "number.min": `That ${label} id is not valid.`, "number.max": `That ${label} id is not valid.` });
const stars = (label) =>
  Joi.number().min(1).max(5).messages({ "number.base": `${label} must be a number from 1 to 5.`, "number.min": `${label} must be from 1 to 5.`, "number.max": `${label} must be from 1 to 5.` });
const yes = (label) => Joi.boolean().strict().required().messages({ "boolean.base": `${label} must be true or false.`, "any.required": `${label} is missing.` });
const flag = (label) => Joi.string().valid("0", "1").messages({ "any.only": `${label} must be 0 or 1.` });

/* The site's free-text rule: anything except < and > (sniff-node SAFE_TEXT_PATTERN). */
const freeText = (label, max) =>
  Joi.string()
    .trim()
    .max(max)
    .pattern(/^[^<>]*$/)
    .allow("")
    .messages({ "string.max": `${label} can be up to ${max} characters.`, "string.pattern.base": `${label} can't contain < or >.`, "string.base": `${label} must be text.` });

const list = listQuerySchema(Object.keys(SORTS))
  .keys({
    kind: Joi.array()
      .items(Joi.string().valid(...KIND_KEYS).messages({ "any.only": `Kind must be one of ${KIND_KEYS.join(", ")}.` }))
      .single()
      .unique(),
    status: Joi.string().valid("shown", "hidden").messages({ "any.only": "Status must be shown or hidden." }),
    rating_min: stars("Lowest stars"),
    rating_max: stars("Highest stars"),
    created_from: day("Written from"),
    created_to: day("Written to"),
    space_id: id("space"),
    host_id: id("host"),
    guest_id: id("guest"),
    booking: Joi.string().trim().max(30).pattern(/^[A-Za-z0-9-]+$/).messages({ "string.pattern.base": "A booking is its id or its booking number.", "string.max": "A booking is its id or its booking number." }),
    anonymous: flag("Anonymous"),
    has_text: flag("Written text"),
  })
  .custom((v, helpers) => {
    if (v.rating_min !== undefined && v.rating_max !== undefined && v.rating_min > v.rating_max) return helpers.message("The lowest stars must not be above the highest stars.");
    if (v.created_from && v.created_to && v.created_from > v.created_to) return helpers.message("“Written from” must be on or before “Written to”.");
    return v;
  });

const reviewText = freeText("The review", 2000)
  .custom((value, helpers) => {
    const words = restrictedWords(value, RESTRICTED_FREE_TEXT_WORDS);
    return words.length ? helpers.error("any.restrictedWord", { word: wordList(words) }) : value;
  })
  .required()
  .messages({ "any.required": "The review text is missing (send an empty text for none).", "any.restrictedWord": "“{{#word}}” is not allowed here. Please use different wording." });

module.exports = {
  list,
  idParam: Joi.object({ reviewId: id("review").required() }),
  visibility: Joi.object({ visible: yes("Shown"), reason: freeText("The reason", 500) }),
  /* The app's edit-review rules (sniff-node editReviewSchema): 1-5 stars, up to 2000 characters, no < >, the restricted-word list. */
  edit: Joi.object({
    rating: Joi.number()
      .min(1)
      .max(5)
      .multiple(0.5)
      .required()
      .messages({ "any.required": "Please select a star rating.", "number.base": "The rating must be a number from 1 to 5.", "number.min": "The rating must be from 1 to 5 stars.", "number.max": "The rating must be from 1 to 5 stars.", "number.multiple": "The rating goes in whole or half stars." }),
    text: reviewText,
    anonymous: yes("Anonymous").optional(),
    reason: freeText("The reason", 500),
  }),
  remove: Joi.object({
    confirm: Joi.string().trim().max(20).required().messages({ "any.required": "Type DELETE to confirm.", "string.empty": "Type DELETE to confirm.", "string.max": "Type DELETE to confirm." }),
    reason: freeText("The reason", 500),
  }),
  freeText,
};
