const Joi = require("joi");
const provisioning = require("../../services/account-provisioning.service");
const { STATE_CODES, filterOptions } = require("../dashboard/dashboard.helper");
const edit = require("./customers.edit");
const { customerColumns } = require("./customers.create-fields");

const limits = Object.freeze({ name: 50, firstname_bytes: 47, email: 191, mobile: 20, business_name: 100, abn: 11 });
const welcome = require("../../services/customer-welcome.service");
const options = {
  limits,
  states: filterOptions.states,
  blocked_words: {
    name: [...edit.RESTRICTED_NAME_WORDS].filter(word => !edit.RESTRICTED_NAME_EXCEPT.has(word)),
    free_text: [...edit.RESTRICTED_FREE_TEXT_WORDS],
  },
};

const email = provisioning.verificationFields.email.pattern(/^[^*<>]+$/).messages({
  "string.pattern.base": "Please enter a valid email address.",
});
const mobile = Joi.string().trim().max(limits.mobile).pattern(/^\+?[\d ()-]+$/).required().custom((value, helpers) => {
  const number = edit.normaliseMobile(value);
  if (!number || (value.startsWith("+") && !value.startsWith("+61"))) return helpers.error("string.pattern.base");
  return number.startsWith("0") ? number : "0" + number;
}).messages({
  "any.required": "Please enter the phone number.",
  "string.empty": "Please enter the phone number.",
  "string.max": "Phone number is too long.",
  "string.pattern.base": "Please enter a valid Australian phone number.",
});

const businessName = Joi.string().trim().max(limits.business_name).allow("").pattern(/^[^<>]*$/)
  .custom((value, helpers) => {
    const words = edit.restrictedWords(value, edit.RESTRICTED_FREE_TEXT_WORDS);
    return words.length ? helpers.error("any.restrictedWord", { word: edit.wordList(words) }) : value;
  }).messages({
    "string.max": "Business name must be 100 characters or less.",
    "string.pattern.base": "Business name cannot contain the < or > characters.",
    "any.restrictedWord": "“{{#word}}” is not allowed here.",
  });

const createSchema = Joi.object({
  email,
  // The sign-in store's encrypted first name must fit its 100-character column.
  firstname: edit.nameRule("First name", true).custom((value, helpers) =>
    Buffer.byteLength(value, "utf8") > limits.firstname_bytes ? helpers.error("string.bytes") : value,
  ).messages({ "string.bytes": "Please shorten the first name so the sign-in service can store it." }),
  lastname: edit.nameRule("Last name", true),
  mobile,
  state: Joi.string().trim().uppercase().valid(...STATE_CODES).required().messages({
    "any.only": "Please select a state.",
    "any.required": "Please select a state.",
    "string.empty": "Please select a state.",
  }),
  account_type: edit.schema.extract("account_type"),
  user_type: edit.schema.extract("user_type"),
  abn: Joi.when("user_type", {
    is: "1",
    then: Joi.string().trim().length(limits.abn).pattern(/^\d+$/).required().messages({
      "string.empty": "Please enter the 11-digit ABN number.",
      "any.required": "Please enter the 11-digit ABN number.",
      "string.length": "ABN must be exactly 11 digits.",
      "string.pattern.base": "ABN must be exactly 11 digits.",
    }),
    otherwise: Joi.valid("").optional(),
  }),
  business_name: Joi.when("user_type", { is: "1", then: businessName, otherwise: Joi.valid("").optional() }),
  is_newsletter: Joi.number().integer().valid(0, 1).default(0),
}).required().messages({ "object.unknown": "This field cannot be set when creating a customer." });

/**
 * Creates a customer and starts the standard welcome flow only after commit.
 *
 * @param {object} input - Validated profile and consent.
 * @param {object} actor - Authenticated administrator and session.
 * @returns {Promise<object>} Registration outcome independent of delivery.
 */
async function createCustomer(input, actor) {
  const result = await provisioning.provisionAccount(input, actor, { kind: "customer", columns: customerColumns(input) });
  if (result.status === "1" && result.type === "customer_created" && result.code === 201) {
    try {
      await welcome.start(result.data.id, actor.id, input);
    } catch {
      console.warn("[customer] Welcome service unavailable for account %d.", result.data.id);
    }
  }
  return result;
}

module.exports = { options, createSchema, createCustomer };
