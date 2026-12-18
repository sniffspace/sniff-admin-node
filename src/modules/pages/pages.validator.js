// Page manager - what a request may hold. The words themselves are checked field by field against
// the page file (pages.content.js), because each field's limit comes from the words it ships with.
const Joi = require("joi");
const { listQuerySchema } = require("../../helpers/pagination.helper");
const { SORTS } = require("./pages.list");

/* "none" before a page has a draft; "<version>.<revision>" of the draft the admin started from. */
const draftToken = Joi.string()
  .pattern(/^(?:none|\d{1,9}\.\d{1,9})$/)
  .required()
  .messages({ "string.pattern.base": "This page's draft marker is not valid. Open the page again.", "any.required": "This page's draft marker is missing. Open the page again.", "string.base": "This page's draft marker is not valid. Open the page again." });
const path = Joi.string().max(300).pattern(/^(?:sections|page)\/[^<>]+$/).required().messages({ "string.pattern.base": "That part of the page can't be changed here.", "string.max": "That part of the page can't be changed here.", "any.required": "Say which part of the page this is for.", "string.base": "That part of the page can't be changed here." });
/* A whole list (cards, rows, steps, paragraphs, a legal text's blocks): its entries are checked one by
   one against the page file (pages.lists.js), which reads only the keys it knows. */
const wholeList = Joi.array().items(Joi.alternatives().try(Joi.string().allow("").max(100000), Joi.object().unknown(true)));

module.exports = {
  list: listQuerySchema(SORTS).keys({
    group: Joi.string().valid("content", "legal", "site").messages({ "any.only": "Choose a valid page group." }),
    state:Joi.string().valid("active","bin"),
    status: Joi.string().valid("original", "live", "draft", "scheduled").messages({ "any.only": "Choose an original page, a published page, a draft or a scheduled page." }),
  }),
  key: Joi.object({ key: Joi.string().pattern(/^[a-z0-9_]{1,64}$/).required().messages({ "string.pattern.base": "That page name is not valid.", "any.required": "That page name is not valid." }) }),
  revision: Joi.object({ version: Joi.number().integer().positive().max(999999999).required(), key: Joi.string().pattern(/^[a-z0-9_]{1,64}$/).required().messages({ "string.pattern.base": "That page name is not valid.", "any.required": "That page name is not valid." }) }),
  draft: Joi.object({
    draft_token: draftToken,
    note: Joi.string().trim().max(255).pattern(/^[^<>]*$/).allow("").default("").messages({ "string.max": "The note can be up to 255 characters.", "string.pattern.base": "The note can't contain < or >.", "string.base": "The note must be text." }),
    /* Every change the draft should hold (at most one per field or list).
       A value may be longer than the 20,000-character field limit as sent: pasted HTML carries
       attributes and styles that cleaning removes, and the limit is checked on what is kept. */
    edits: Joi.array()
      .items(Joi.object({ path, value: Joi.alternatives().try(Joi.string().allow("").max(100000), Joi.boolean(), Joi.when("path", { is: Joi.string().pattern(/\/(?:cards|rows)$/), then: wholeList, otherwise: wholeList.max(1000) })).required().messages({ "alternatives.match": "Please enter words or choose on or off.", "any.required": "Please enter words or choose on or off." }) }))
      .max(3000)
      .required()
      .messages({ "array.max": "A draft can hold up to 3,000 changes.", "any.required": "Send the page's changes.", "array.base": "Send the page's changes as a list." }),
  }),
  token: Joi.object({ draft_token: draftToken }),
  restore: Joi.object({
    draft_token: draftToken,
    /* 0 = the page file's own words. */
    version: Joi.number().integer().min(0).max(999999999).required().messages({ "number.base": "Choose a version to go back to.", "number.integer": "Choose a version to go back to.", "number.min": "Choose a version to go back to.", "number.max": "Choose a version to go back to.", "any.required": "Choose a version to go back to." }),
  }),
  picture: Joi.object({ path }),
};
