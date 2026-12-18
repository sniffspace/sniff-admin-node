const Joi = require("joi");
const { searchField } = require("../../helpers/pagination.helper");
const { validate } = require("../../middlewares/validate.middleware");

// The same table also contains credentials, notification recipients and operational switches.
const fields = [
  { group: "Site and contact", key: "site_name", label: "Site name", kind: "text", max_length: 100, required: true,
    help: "The public name used on the website and in the app." },
  { group: "Site and contact", key: "site_email", label: "Public email", kind: "email", max_length: 100, required: true,
    help: "The contact email visitors see on the site." },
  { group: "Site and contact", key: "site_phone", label: "Public phone", kind: "tel", max_length: 10,
    help: "Use 10 Australian digits, including the leading zero." },
  { group: "Site and contact", key: "site_address", label: "Public address", kind: "textarea", max_length: 100,
    help: "The suburb or address displayed in the site footer." },
  { group: "Site and contact", key: "legal_contact_email", label: "Legal contact email", kind: "email", max_length: 254, required: true,
    help: "The public contact for the terms and privacy policy." },
  { group: "Company details", key: "company_name", label: "Company name", kind: "text", max_length: 100,
    help: "The company name on receipts and invoices. Leave blank to use the site name." },
  { group: "Company details", key: "company_abn", label: "Australian business number", kind: "abn", max_length: 14,
    help: "The 11-digit ABN on receipts and invoices. Spaces between groups are optional." },
  { group: "Company details", key: "company_address", label: "Company address", kind: "textarea", max_length: 255,
    help: "The registered address for receipts and invoices. This is separate from the public footer." },
  { group: "Listing limits", key: "space_photo_min_count", label: "Minimum space photos", kind: "integer", min: 1, max: 20, max_length: 2, required: true,
    help: "Photos a host needs before publishing a space." },
  { group: "Listing limits", key: "space_photo_max_count", label: "Maximum space photos", kind: "integer", min: 1, max: 20, max_length: 2, required: true,
    help: "Most photos a host can upload for a space." },
  { group: "Listing limits", key: "space_max_dogs_min", label: "Minimum dog capacity", kind: "integer", min: 1, max: 99, max_length: 2, required: true,
    help: "The smallest number of dogs a host can set as the space’s capacity per booking." },
  { group: "Social links", key: "facebook", label: "Facebook", kind: "url", domains: ["facebook.com", "fb.me"], max_length: 1000,
    help: "Link to the public Facebook page." },
  { group: "Social links", key: "instagram", label: "Instagram", kind: "url", domains: ["instagram.com"], max_length: 1000,
    help: "Link to the public Instagram profile." },
  { group: "Social links", key: "ticktok", label: "TikTok", kind: "url", domains: ["tiktok.com"], max_length: 1000,
    help: "Link to the public TikTok profile." },
  { group: "Social links", key: "youtube", label: "YouTube", kind: "url", domains: ["youtube.com", "youtu.be"], max_length: 1000,
    help: "Link to the public YouTube channel." },
  { group: "App stores", key: "android_store_url", label: "Google Play", kind: "url", domains: ["play.google.com"], max_length: 1000,
    help: "The Android app listing on Google Play." },
  { group: "App stores", key: "ios_store_url", label: "App Store", kind: "url", domains: ["apps.apple.com", "itunes.apple.com"], max_length: 1000,
    help: "The iPhone and iPad app listing on the App Store." },
  { group: "Website metadata", key: "site_meta_title", label: "Default page title", kind: "text", max_length: 100,
    help: "The default title for pages on the original website." },
  { group: "Website metadata", key: "meta_description", label: "Default description", kind: "textarea", max_length: 150,
    help: "A plain text summary for the original website." },
  { group: "Website metadata", key: "meta_keyword", label: "Default keywords", kind: "text", max_length: 150,
    help: "The original website’s page keywords, separated by commas." },
].map(field => ({ required: false, ...field }));

const keys = fields.map(field => field.key);
const params = Joi.object({
  key: Joi.string().valid(...keys).required().messages({ "any.only": "Choose a supported site setting." }),
});
const revision = Joi.string().length(64).hex().required().messages({ "string.hex": "Refresh the setting and try again." });
const privateText = /(?:api[_-]?key|password|secret|token|signature|credential)\s*[:=]|\bbearer\s+\S+|-----BEGIN .*PRIVATE KEY-----/i;

/**
 * Checks a public profile or store link without fetching it.
 * @param {string} value - Submitted address.
 * @param {string[]} domains - Permitted public domains for this field.
 * @returns {boolean} Whether this is a supported public link.
 */
function publicLink(value, domains) {
  try {
    const url = new URL(value);
    return /^https?:\/\//i.test(value) && !/[\s\\]/.test(value) && !url.username && !url.password && !url.port
      && domains.some(host => url.hostname === host || url.hostname.endsWith("." + host))
      && !privateText.test(decodeURIComponent(value));
  } catch {
    return false;
  }
}

/**
 * Builds a setting's validation from the same limits sent to the editor.
 * @param {object} field - Server-owned setting definition.
 * @returns {object} Joi string schema for stored and submitted public values.
 */
function valueRule(field) {
  const forbidden = field.kind === "textarea" ? /[<>]|[^\P{Cc}\r\n]/u : /[<>\p{Cc}]/u;
  let rule = Joi.string().trim().max(field.max_length).required()
    .pattern(forbidden, { invert: true }).pattern(privateText, { invert: true });
  let format = "Use plain text without markup or private details.";
  if (field.kind === "integer") {
    rule = rule.pattern(/^[1-9]\d*$/).custom((value, helpers) =>
      Number(value) >= field.min && Number(value) <= field.max ? value : helpers.error("any.invalid"));
    format = "Enter a whole number from " + field.min + " to " + field.max + ".";
  }
  if (field.kind === "email") rule = rule.email({ tlds: { allow: false } });
  if (field.kind === "tel") {
    rule = rule.pattern(/^0[0-9]{9}$/);
    format = "Enter 10 digits starting with zero.";
  }
  if (field.kind === "abn") {
    rule = rule.pattern(/^\d{2} ?\d{3} ?\d{3} ?\d{3}$/);
    format = "Enter an 11-digit ABN.";
  }
  if (field.kind === "url") {
    rule = rule.custom((value, helpers) => publicLink(value, field.domains) ? value : helpers.error("any.invalid"));
    format = "Enter a public link to " + field.domains.join(" or ") + ".";
  }
  if (!field.required) rule = rule.allow("");
  return rule.messages({
    "string.empty": "Please enter the " + field.label.toLowerCase() + ".",
    "string.max": "Use no more than " + field.max_length + " characters.",
    "string.email": "Enter a valid email address.",
    "string.pattern.base": format,
    "string.pattern.invert.base": format,
    "any.invalid": format,
    "string.base": "Enter a text value.",
  });
}

const rules = new Map(fields.map(field => [field.key, valueRule(field)]));
const changes = new Map(fields.map(field => [field.key, validate(Joi.object({ revision, value: rules.get(field.key) }))]));

/**
 * Applies the field-specific schema only after the route key is checked.
 * @param {object} req - Request with a validated setting key.
 * @param {object} res - Express response.
 * @param {Function} next - Continues to the save handler after validation.
 * @returns {object|void} Validation response or the next middleware result.
 */
function update(req, res, next) {
  return changes.get(req.validParams.key)(req, res, next);
}

const query = Joi.object({
  search: searchField,
  category: Joi.string().trim().allow("").valid(...new Set(fields.map(field => field.group))),
});

module.exports = { fields, keys, params, update, rules, query };
