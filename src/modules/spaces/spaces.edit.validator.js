// The space edit form - the app's own field rules and wording (sniff-node
// validator.js updateSpaceSchema + addSpaceSchema, field limits = column sizes).
// The admin form always sends every field, so this checks shape and limits; the
// rules that need the stored row (an unchanged old value is kept even when today's
// choices would refuse it, publish-time required fields, lookups, photos) are in
// spaces.edit.js.
const Joi = require("joi");
const { restrictedWords, wordList, RESTRICTED_FREE_TEXT_WORDS } = require("../customers/customers.edit");

const SAFE = /^[^<>]*$/;
const SAFE_HINT = "cannot contain the < or > characters";
/* Emoji and other 4-byte characters cannot be stored in these columns (the app's utf8mb3 check). */
const hasAstral = (value) => [...String(value)].some((ch) => ch.codePointAt(0) > 0xffff);
const EMOJI = "Please remove emoji and special symbols - they can't be saved yet.";

const storable = (value, helpers) => (hasAstral(value) ? helpers.error("any.emojiNotSupported") : value);
const notRestricted = (value, helpers) => {
  const words = restrictedWords(value, RESTRICTED_FREE_TEXT_WORDS);
  return words.length ? helpers.error("any.restrictedWord", { word: wordList(words) }) : value;
};

/* Free text: trimmed, a column-size cap, no < >, no emoji, the restricted-word list. */
const text = (label, max, { min = 0, restricted = true, required = false } = {}) => {
  let s = Joi.string().trim().max(max).pattern(SAFE).custom(storable);
  if (restricted) s = s.custom(notRestricted);
  if (min > 0) s = s.min(min);
  s = required ? s.required() : s.allow("");
  return s.messages({
    "string.base": `${label} must be text.`,
    "string.empty": `Please enter ${label.toLowerCase()}.`,
    "any.required": `Please enter ${label.toLowerCase()}.`,
    "string.max": `${label} cannot be longer than ${max} characters.`,
    "string.min": `${label} must be at least ${min} characters.`,
    "string.pattern.base": `${label} ${SAFE_HINT}.`,
    "any.emojiNotSupported": EMOJI,
    "any.restrictedWord": "“{{#word}}” is not allowed here. Please use different wording.",
  });
};
/* null = never answered (old listings); it is kept as it is unless the admin answers. */
const flag = (label) => Joi.number().integer().valid(0, 1).allow(null).required().messages({ "any.only": `${label} must be yes or no.`, "number.base": `${label} must be yes or no.`, "any.required": `${label} is missing.` });
const ids = (label) =>
  Joi.array()
    .items(Joi.number().integer().min(1).max(2147483647).messages({ "number.base": `${label}: choose from the list.`, "number.integer": `${label}: choose from the list.`, "number.min": `${label}: choose from the list.` }))
    .unique()
    .max(30)
    .required()
    .messages({ "array.unique": `${label}: each option once.`, "array.max": `${label}: too many options.`, "any.required": `${label} is missing.` });
const url = Joi.string().trim().max(2048).uri({ scheme: ["http", "https"] }).messages({ "string.uri": "A photo address is not valid.", "string.uriCustomScheme": "A photo address is not valid.", "string.max": "A photo address is too long." });

const edit = Joi.object({
  name: text("Space name", 100, { required: true }).messages({ "any.restrictedWord": "“{{#word}}” is not allowed in a space name. Please choose another name.", "string.empty": "Please enter a name for the space.", "any.required": "Please enter a name for the space." }),
  shortdesc: text("Short description", 100),
  longdesc: text("Long description", 5000),

  address: text("Address", 255, { restricted: false }),
  flatNumber: text("Flat number", 100, { restricted: false }),
  streetNumber: text("Street number", 100, { restricted: false }),
  streetName: text("Street name", 100, { restricted: false }),
  streetType: text("Street type", 100, { restricted: false }),
  country: Joi.string().trim().valid("AU", "").required(),
  addresstype: Joi.string().trim().valid("default", "other", "").required(),
  suburb: text("Suburb", 45, { restricted: false }),
  state: Joi.string().trim().valid("NSW", "VIC", "QLD", "WA", "SA", "TAS", "ACT", "NT", "").required().messages({ "any.only": "Please select a state.", "any.required": "Please select a state." }),
  postcode: Joi.string().trim().pattern(/^[0-9]{4}$/).allow("").required().messages({ "string.pattern.base": "Please enter a valid 4-digit Australian postcode.", "any.required": "Please enter a postcode." }),
  latitude: Joi.number().min(-90).max(90).allow(null).required().messages({ "number.base": "Latitude must be a number.", "number.min": "Latitude must be between -90 and 90.", "number.max": "Latitude must be between -90 and 90." }),
  longitude: Joi.number().min(-180).max(180).allow(null).required().messages({ "number.base": "Longitude must be a number.", "number.min": "Longitude must be between -180 and 180.", "number.max": "Longitude must be between -180 and 180." }),

  spacesize: Joi.number().positive().max(1000000).allow(null).required().messages({ "number.base": "Space size must be a number.", "number.positive": "Space size must be greater than 0.", "number.max": "Space size cannot be greater than 1,000,000." }),
  spacesizeunit: Joi.string().trim().max(20).allow("").required().messages({ "string.max": "That size unit is not one of the choices." }),
  fencing: Joi.string().trim().max(20).allow("").required().messages({ "string.max": "Please select a valid type of fencing." }),
  fencingtype: Joi.string().trim().max(100).allow("").required().messages({ "string.max": "Please select a valid fence type." }),
  fencingheight: Joi.number().integer().min(0).max(10000).allow(null).required().messages({ "number.base": "Fence height must be a whole number.", "number.integer": "Fence height must be a whole number." }),
  escape_proof: text("Fencing comment", 2000),
  dog_size: Joi.array().items(Joi.number().integer().valid(1, 2, 3, 4, 5).messages({ "any.only": "Choose dog sizes from the list." })).unique().max(5).required().messages({ "array.unique": "Each dog size once." }),
  activities: ids("Activities"),
  amenities: ids("Amenities"),
  thingstoconsider: ids("Things to consider"),
  space_rules: Joi.array()
    .items(text("Each space rule", 120).min(1).messages({ "string.empty": "A space rule cannot be empty - remove it instead.", "string.min": "A space rule cannot be empty - remove it instead." }))
    .max(30)
    .required()
    .messages({ "array.max": "You can add up to 30 space rules." }),

  propertyotherpets: flag("Other pets on the property"),
  propertyotherpetsvisibility: flag("Pets visible to visitors"),
  propertyotherpetsdetails: text("Pet details", 1000),
  propertypeople: flag("People on the property"),
  propertypeoplevisibility: flag("People visible to visitors"),
  propertypeopledetails: text("People details", 1000),
  suranimals: flag("Surrounding animals"),
  suranimalsdetails: text("Surrounding animals details", 1000),
  surpeople: flag("Surrounding people"),
  surpeopledetails: text("Surrounding people details", 1000),
  contactlessentry: flag("Contactless entry"),
  accessinstructions: text("Access instructions", 2000).custom((v, h) => (v && v.length < 6 ? h.error("string.min", { limit: 6 }) : v)).messages({ "string.min": "Access instructions must be at least 6 characters." }),
  booking_instruction: text("Booking instructions", 2000),

  hourrate: Joi.number().integer().min(0).max(9999).allow(null).required().messages({ "number.base": "Please enter the price per hour.", "number.integer": "Price per hour must be a whole dollar amount.", "number.min": "Price per hour cannot be negative.", "number.max": "Price per hour is too large." }),
  additional_price: Joi.number()
    .min(0)
    .max(9999)
    .custom((v, h) => (v === null || Math.abs(Math.round(v * 100) - v * 100) < 1e-6 ? v : h.error("number.cents")))
    .allow(null)
    .required()
    .messages({ "number.base": "Please enter the price for an additional dog.", "number.min": "Price for an additional dog cannot be negative.", "number.max": "Price for an additional dog is too large.", "number.cents": "Price for an additional dog can have at most 2 decimal places." }),
  maxdogs: Joi.number().integer().min(1).max(99).allow(null).required().messages({ "number.base": "Please select the max dogs allowed per booking.", "number.integer": "Please select the max dogs allowed per booking.", "number.min": "Max dogs allowed per booking must be at least 1.", "number.max": "Max dogs allowed per booking cannot be more than 99." }),
  timeperbooking: Joi.string().trim().max(11).allow("").required().messages({ "string.max": "Please select a valid max time per single booking." }),
  gap_between_bookings: Joi.number().integer().min(0).max(1440).allow(null).required().messages({ "number.base": "Please select the time between two bookings.", "number.integer": "Please select the time between two bookings.", "number.min": "Time between two bookings cannot be negative.", "number.max": "Time between two bookings is too large." }),
  advance_booking_hours: Joi.number().integer().min(0).max(24).allow(null).required().messages({ "number.base": "Advance booking hours must be a whole number between 0 and 24.", "number.integer": "Advance booking hours must be a whole number between 0 and 24.", "number.min": "Advance booking hours must be a whole number between 0 and 24.", "number.max": "Advance booking hours must be a whole number between 0 and 24." }),
  host_notification: flag("Host approval notice"),

  /* In order; the first is the cover. A thumbnail travels with its photo. */
  photos: Joi.array()
    .items(Joi.object({ main: url.required(), thumb: url.allow("", null) }))
    .max(20)
    .required()
    .messages({ "array.max": "A space can have up to 20 photos.", "any.required": "The photo list is missing." }),
  reason: text("The reason", 500),
});

/* The schema the save uses (a function, so the route and the save read the same one). */
const forUpdate = () => ({ schema: edit });
const create = edit.keys({
  name: text("Space name", 100).allow(""),
  owner_id: Joi.number().integer().min(1).max(2147483647).required(),
  isdraft: Joi.boolean().required(),
  acknowledge: Joi.boolean().required(),
  client_request_id: Joi.string().guid({ version: ['uuidv4'] }).required(),
});

module.exports = { edit, create, forUpdate, hasAstral };
