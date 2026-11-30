// The admin's own profile: old myAdmin's rules (modules/mod_user/js/update_profile.php), the
// same checks in the same order, with the wording tidied. The name and surname follow the app's
// name rule (they are kept in the sign-in service too); the mobile the app's AU rule (checked in
// the helper). Column sizes that are smaller than these rules are checked in the helper, against
// the real dtm_user columns.
const Joi = require("joi");
const { NAME_PATTERN, NAME_HINT } = require("../customers/customers.edit");

/** The page's own limits; the form shows the smaller of these and the column's size. */
const RULE_LIMITS = Object.freeze({ firstname: 50, lastname: 50, username: 30, phone: 10, fax: 10, address: 255, suburb: 100, state: 50, postcode: 4, password: 30 });

const NO_ANGLE = /^[^<>]*$/;

/* Phone and fax: digits only, exactly 10 (old: minlength 10, maxlength 10, digits only); spaces typed are dropped. */
const tenDigits = (label) =>
  Joi.string()
    .replace(/\s+/g, "")
    .allow("")
    .pattern(/^\d+$/)
    .length(10)
    .messages({
      "string.pattern.base": `${label} can contain digits only.`,
      "string.length": `${label} must be 10 digits long.`,
    });

const freeText = (label, max) =>
  Joi.string()
    .trim()
    .allow("")
    .max(max)
    .pattern(NO_ANGLE)
    .messages({
      "string.max": `${label} can be up to ${max} characters.`,
      "string.pattern.base": `${label} cannot contain the < or > characters.`,
    });

const save = Joi.object({
  firstname: Joi.string()
    .trim()
    .min(1)
    .max(RULE_LIMITS.firstname)
    .pattern(NAME_PATTERN)
    .required()
    .messages({
      "string.empty": "Please enter your name.",
      "any.required": "Please enter your name.",
      "string.min": "Name must be 1 to 50 characters.",
      "string.max": "Name must be 1 to 50 characters.",
      "string.pattern.base": `Name can only contain ${NAME_HINT}`,
    }),
  username: Joi.string()
    .trim()
    .required()
    .min(6)
    .max(RULE_LIMITS.username)
    .custom((value, helpers) => {
      if (/\s/.test(value)) return helpers.error("username.space");
      if (value.startsWith("_")) return helpers.error("username.underscore");
      if (!/^[A-Za-z0-9_]+$/.test(value)) return helpers.error("username.chars");
      return value;
    })
    .messages({
      "string.empty": "Please enter your username.",
      "any.required": "Please enter your username.",
      "string.min": "Username must have at least 6 characters.",
      "string.max": "Username can be up to 30 characters.",
      "username.space": "Whitespace is not allowed in the username.",
      "username.underscore": "Username should not start with an underscore (_).",
      "username.chars": "Username can only contain letters, numbers and underscores (_).",
    }),
  /* Kept in the sign-in service: sent only once this session has entered its access code. */
  lastname: Joi.string()
    .trim()
    .allow("")
    .max(RULE_LIMITS.lastname)
    .pattern(NAME_PATTERN)
    .messages({
      "string.max": "Surname must be 1 to 50 characters.",
      "string.pattern.base": `Surname can only contain ${NAME_HINT}`,
    }),
  mobile: Joi.string().trim().allow("").max(20).pattern(/^[0-9+\-\s()]*$/).messages({
    "string.max": "Phone number is too long.",
    "string.pattern.base": "Please enter a valid Australian phone number.",
  }),
  password: Joi.string()
    .allow("")
    .min(7)
    .max(RULE_LIMITS.password)
    .custom((value, helpers) => {
      if (!/[A-Z]/.test(value) || !/\d/.test(value) || !/[^A-Za-z0-9\s]/.test(value)) return helpers.error("password.strength");
      if (/\s/.test(value)) return helpers.error("password.space");
      return value;
    })
    .messages({
      "string.min": "Password must have at least 7 characters.",
      "string.max": "Password can be up to 30 characters.",
      "password.strength": "Password must have at least one uppercase letter, one digit and one special character.",
      "password.space": "Whitespace is not allowed in the password.",
    }),
  /* `is` must be required: Joi's `is` otherwise also matches a password that was not sent at all. */
  confirm_password: Joi.when("password", {
    is: Joi.string().min(1).required(),
    then: Joi.string().empty("").required().valid(Joi.ref("password")).messages({
      "any.required": "Please confirm the new password.",
      "any.only": "Confirm password must be the same as the new password.",
    }),
    otherwise: Joi.string().allow(""),
  }),
  phone: tenDigits("Phone"),
  fax: tenDigits("Fax"),
  address: freeText("Address", RULE_LIMITS.address),
  suburb: freeText("Suburb", RULE_LIMITS.suburb),
  state: freeText("State", RULE_LIMITS.state),
  country_id: Joi.number().integer().min(0).max(2147483647).messages({
    "number.base": "Please choose a country from the list.",
    "number.integer": "Please choose a country from the list.",
    "number.min": "Please choose a country from the list.",
    "number.max": "Please choose a country from the list.",
  }),
  postcode: Joi.string().trim().allow("").pattern(/^\d+$/).length(4).messages({
    "string.pattern.base": "Postcode can contain digits only.",
    "string.length": "Postcode must be 4 digits.",
  }),
}).messages({ "object.unknown": "“{{#key}}” cannot be changed here." });

module.exports = { save, RULE_LIMITS };
