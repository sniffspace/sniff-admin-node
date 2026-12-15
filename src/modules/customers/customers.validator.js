const Joi = require("joi");
const { listQuerySchema, MAX_PAGE } = require("../../helpers/pagination.helper");
const { day } = require("../dashboard/dashboard.validator");
const { STATE_CODES } = require("../dashboard/dashboard.helper");
const { SORTS } = require("./customers.queries");
const { EDITABLE_FLAGS, BULK } = require("./customers.helper");

const flag = (label) => Joi.string().valid("0", "1").messages({ "any.only": `${label} must be "0" or "1".` });
/* A filter that may repeat in the address (?account_type=dog&account_type=both) or appear once. */
const many = (values, label) =>
  Joi.array()
    .items(Joi.string().valid(...values).messages({ "any.only": `${label} must be one of ${values.join(", ")}.` }))
    .single()
    .unique();

const id = (message) => Joi.number().integer().min(1).max(2147483647).messages({ "number.base": message, "number.integer": message, "number.min": message, "number.max": message });
const BULK_MAX = 100;

module.exports = {
  BULK_MAX,
  idParam: Joi.object({
    id: Joi.number().integer().min(1).max(2147483647).required().messages({ "number.base": "That customer id is not valid.", "number.min": "That customer id is not valid." }),
  }),
  list: listQuerySchema(Object.keys(SORTS))
    .keys({
      overview: Joi.string().valid("1"),
      user_status: Joi.string().valid("verified", "unverified", "suspended", "deleted"),
      space_status: Joi.string().valid("active", "disabled", "none"),
      status: Joi.string().valid("active", "deactivated", "deleted").messages({ "any.only": "Status must be active, deactivated or deleted." }),
      verified: flag("Verified"),
      account_type: many(["dog", "space", "both", "none"], "Account type"),
      user_type: Joi.string().valid("1", "2").messages({ "any.only": "Account kind must be 1 (business) or 2 (personal)." }),
      sign_in: many(["0", "1", "2", "3"], "Sign-in method"),
      two_fa: flag("Email code"),
      newsletter: flag("Newsletter"),
      state: Joi.string().trim().uppercase().valid(...STATE_CODES).messages({ "any.only": `State must be one of ${STATE_CODES.join(", ")}.` }),
      joined_from: day("Joined from"),
      joined_to: day("Joined to"),
      login_from: day("Last sign-in from"),
      login_to: day("Last sign-in to"),
      never_signed_in: Joi.string().valid("1").messages({ "any.only": "Never signed in must be 1." }),
    })
    .custom((v, helpers) => {
      if (v.joined_from && v.joined_to && v.joined_from > v.joined_to) return helpers.message("“Joined from” must be on or before “Joined to”.");
      if (v.login_from && v.login_to && v.login_from > v.login_to) return helpers.message("“Last sign-in from” must be on or before “Last sign-in to”.");
      if (v.never_signed_in && (v.login_from || v.login_to)) return helpers.message("Choose either “never signed in” or a last sign-in range, not both.");
      return v;
    }),
  upcoming: Joi.object({
    role: Joi.string().valid("host", "guest").required().messages({
      "any.required": "Choose guest or host bookings.",
      "any.only": "Choose guest or host bookings.",
    }),
    space_id: id("That space ID is not valid."),
    page: Joi.number().integer().min(1).max(MAX_PAGE).default(1),
    per_page: Joi.number().integer().min(1).max(25).default(5),
  }),
  bulk: Joi.object({
    action: Joi.string().valid(...Object.keys(BULK)).required().messages({ "any.only": "Choose an action: activate or deactivate.", "any.required": "Choose an action." }),
    ids: Joi.array()
      .items(id("Each selected customer id must be a whole number."))
      .min(1)
      .max(BULK_MAX)
      .unique()
      .required()
      .messages({
        "array.min": "Select at least one customer.",
        "array.max": `Select up to ${BULK_MAX} customers at a time.`,
        "array.unique": "A customer was selected twice.",
        "any.required": "Select at least one customer.",
        "array.base": "Select at least one customer.",
      }),
  }),
  messages: Joi.object({
    channel: Joi.string().valid("email", "sms", "cron").default("email").messages({ "any.only": "Choose email, sms or cron." }),
    before: id("That page marker is not valid."),
  }),
  bankParams: Joi.object({
    id: id("That customer id is not valid.").required(),
    bankId: id("That bank account id is not valid.").required(),
  }),
  signOut: Joi.object({
    session_id: id("That session id is not valid."),
  }),
  deletion: Joi.object({
    mode: Joi.string().valid("grace", "now").required().messages({ "any.only": "Choose how to delete: grace or now.", "any.required": "Choose how to delete: grace or now." }),
    confirm: Joi.string().trim().valid("DELETE").required().messages({ "any.only": "Type DELETE (in capitals) to confirm.", "any.required": "Type DELETE (in capitals) to confirm." }),
  }),
  flags: Joi.object(Object.fromEntries(EDITABLE_FLAGS.map((c) => [c, flag(c)])))
    .min(1)
    .messages({
      "object.min": "Nothing to change.",
      "object.unknown": "Only the account can be switched on or off here. Verification is done by the customer in the app.",
    }),
};

/* The export takes exactly the list's filters, search and order (paging is ignored). */
module.exports.exportQuery = module.exports.list;
